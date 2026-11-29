import { createHash } from 'node:crypto';
import { z } from 'zod';
import { j, num, type Q } from './db';
import type { ProjectConfig } from './config';

/**
 * Budget-guarded, cached LLM access (spec §8.2). AI is OFF unless the project config enables it with a
 * non-zero owner-approved cap and ANTHROPIC_API_KEY is present. When any check fails, callers fall back
 * to deterministic logic. Usage and cost are logged per project and task.
 */
const PRICE_PER_MTOK: Record<string, { in: number; out: number }> = {
  'claude-opus-5-5': { in: 4, out: 20 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
};

export interface BudgetStatus { allowed: boolean; reason: string | null; dailySpent: number; monthlySpent: number; dailyCap: number; monthlyCap: number }

export async function budgetStatus(q: Q, projectId: string, cfg: ProjectConfig, env: Record<string, string | undefined>, portfolioMonthlyCap: number, now = new Date()): Promise<BudgetStatus> {
  const [r] = await q.query<{ day: unknown; month: unknown; portfolio: unknown }>(
    `select coalesce(sum(cost_usd) filter (where project_id = $1 and at >= $2::date), 0) as day,
            coalesce(sum(cost_usd) filter (where project_id = $1 and at >= date_trunc('month', $2::date)), 0) as month,
            coalesce(sum(cost_usd) filter (where at >= date_trunc('month', $2::date)), 0) as portfolio
       from ai_usage`, [projectId, now.toISOString().slice(0, 10)]);
  const s = { dailySpent: num(r.day) ?? 0, monthlySpent: num(r.month) ?? 0, dailyCap: cfg.ai.daily_budget_usd, monthlyCap: cfg.ai.monthly_budget_usd };
  const deny = (reason: string): BudgetStatus => ({ ...s, allowed: false, reason });
  if (!cfg.ai.enabled) return deny('AI disabled in project config (owner approval required)');
  if (cfg.ai.daily_budget_usd <= 0 || cfg.ai.monthly_budget_usd <= 0) return deny('no owner-approved AI budget');
  if (!PRICE_PER_MTOK[cfg.ai.model]) return deny(`no price table for ${cfg.ai.model}; cannot enforce budget`);
  if (!env.ANTHROPIC_API_KEY) return deny('ANTHROPIC_API_KEY not configured');
  if (s.dailySpent >= s.dailyCap) return deny('daily AI budget reached');
  if (s.monthlySpent >= s.monthlyCap) return deny('monthly AI budget reached');
  if ((num(r.portfolio) ?? 0) >= portfolioMonthlyCap) return deny('portfolio monthly AI budget reached');
  return { ...s, allowed: true, reason: null };
}

export interface AiCall<T> {
  task: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  maxTokens?: number;
}

export type AiResult<T> = { ok: true; data: T; cached: boolean } | { ok: false; reason: string };

export async function callAi<T>(
  q: Q, projectId: string, cfg: ProjectConfig, env: Record<string, string | undefined>, portfolioMonthlyCap: number,
  call: AiCall<T>, runState: { calls: number }, client?: { create: (p: unknown) => Promise<unknown> },
): Promise<AiResult<T>> {
  const key = createHash('sha256').update(JSON.stringify([projectId, cfg.ai.model, call.task, call.system, call.user])).digest('hex');
  const [hit] = await q.query<{ response: unknown }>('select response from ai_cache where key = $1 and project_id = $2', [key, projectId]);
  if (hit) {
    const parsed = call.schema.safeParse(hit.response);
    if (parsed.success) {
      await q.query('insert into ai_usage (project_id, task, model, cache_hit) values ($1, $2, $3, true)', [projectId, call.task, cfg.ai.model]);
      return { ok: true, data: parsed.data, cached: true };
    }
  }
  if (runState.calls >= cfg.ai.max_calls_per_run) return { ok: false, reason: 'per-run AI call cap reached' };
  const budget = await budgetStatus(q, projectId, cfg, env, portfolioMonthlyCap);
  if (!budget.allowed) return { ok: false, reason: budget.reason! };
  const price = PRICE_PER_MTOK[cfg.ai.model];
  const maxTokens = call.maxTokens ?? 4000;
  const worstCase = ((call.system.length + call.user.length) / 3 / 1e6) * price.in + (maxTokens / 1e6) * price.out;
  if (budget.dailySpent + worstCase > budget.dailyCap || budget.monthlySpent + worstCase > budget.monthlyCap) {
    return { ok: false, reason: 'call could exceed the remaining AI budget' };
  }
  runState.calls++;
  const create = client?.create ?? (async (p: unknown) => {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    return new Anthropic().beta.messages.create(p as never);
  });
  let res: { stop_reason?: string; content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number } };
  try {
    res = (await create({
      model: cfg.ai.model,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      max_tokens: maxTokens,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: z.toJSONSchema(call.schema) } },
      system: call.system,
      messages: [{ role: 'user', content: call.user }],
    })) as typeof res;
  } catch (e) {
    return { ok: false, reason: `AI call failed: ${(e as Error).message.slice(0, 200)}` };
  }
  const inTok = res.usage?.input_tokens ?? 0, outTok = res.usage?.output_tokens ?? 0;
  const cost = (inTok / 1e6) * price.in + (outTok / 1e6) * price.out;
  await q.query('insert into ai_usage (project_id, task, model, input_tokens, output_tokens, cost_usd) values ($1, $2, $3, $4, $5, $6)',
    [projectId, call.task, cfg.ai.model, inTok, outTok, cost]);
  if (res.stop_reason === 'refusal') return { ok: false, reason: 'model declined the request' };
  const text = (res.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
  let data: unknown;
  try { data = JSON.parse(text); } catch { return { ok: false, reason: 'AI output was not valid JSON' }; }
  const parsed = call.schema.safeParse(data);
  if (!parsed.success) return { ok: false, reason: 'AI output failed schema validation' };
  await q.query('insert into ai_cache (key, project_id, response) values ($1, $2, $3::jsonb) on conflict (key) do nothing', [key, projectId, j(parsed.data)]);
  return { ok: true, data: parsed.data, cached: false };
}
