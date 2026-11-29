import { randomUUID } from 'node:crypto';
import {
  type Db, type RunContext, type ProjectConfig, j, loadProjectConfig, loadGlobalConfig, listProjectIds, ProjectConfig as ProjectConfigSchema, ReservedProject,
  readProjectYaml, syncProject, setConnectorStatus, ingestSignals, buildDailyReport, reportMarkdown, saveReport, repoRoot,
} from '@seo/shared';
import { registerBuiltInConnectors, listConnectors, getConnector, syncConnectorRegistry } from '@seo/shared/connectors/index';
import { syncSeedKeywords, syncCatalogKeywords, syncObservedQueries } from '@seo/shared/agents/demand';
import { runOpportunityDiscovery } from '@seo/shared/agents/opportunity';
import { backlogFromAudit } from '@seo/shared/agents/backlog';
import { evaluateDueExperiments } from '@seo/shared/agents/experiments';
import { inspectSample } from '@seo/shared/connectors/google';
import { parse } from 'yaml';
import { readFileSync } from 'node:fs';
import path from 'node:path';

registerBuiltInConnectors();

export type RunKind = 'daily' | 'weekly' | 'analysis';
export interface RunOptions {
  trigger: 'schedule' | 'manual' | 'dashboard' | 'dry_run' | 'test';
  force?: boolean;
  now?: Date;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  root?: string;
  log?: (m: string, d?: unknown) => void;
  aiClient?: { create: (p: unknown) => Promise<unknown> };
}
interface Step { name: string; status: 'ok' | 'skipped' | 'failed'; message?: string; ms: number }

/** Sync every project's configuration and the connector registry into the database. */
export async function syncAll(db: Db, root = repoRoot()) {
  const enabled = new Map(loadGlobalConfig(root).projects.map((p) => [p.id, p.enabled]));
  for (const id of listProjectIds(root)) {
    const raw = parse(readFileSync(path.join(root, 'projects', id, 'config.yaml'), 'utf8'));
    if (raw.status === 'disabled' || !enabled.get(id)) {
      const r = ReservedProject.safeParse({ ...raw, status: 'disabled' });
      await syncProject(db, { project_id: id, name: r.success ? r.data.name : id, status: 'disabled' }, { ...raw, status: 'disabled' });
    } else {
      const cfg = ProjectConfigSchema.parse(raw);
      await syncProject(db, cfg, cfg);
    }
  }
  await syncConnectorRegistry(db);
}

export async function acquireLock(db: Db, name: string, holder: string, ttlMinutes = 50): Promise<boolean> {
  const r = await db.query(
    `insert into locks (name, holder, expires_at) values ($1, $2, now() + ($3 || ' minutes')::interval)
     on conflict (name) do update set holder = excluded.holder, acquired_at = now(), expires_at = excluded.expires_at
       where locks.expires_at < now() returning name`, [name, holder, String(ttlMinutes)]);
  return r.length > 0;
}
export async function releaseLock(db: Db, name: string, holder: string) {
  await db.query('delete from locks where name = $1 and holder = $2', [name, holder]);
}

const CADENCE: Record<RunKind, string[]> = {
  daily: ['site_crawler', 'gsc', 'ga4', 'event_calendar', 'crm_manual'],
  weekly: ['site_crawler', 'pagespeed', 'competitor_pages', 'event_calendar'],
  analysis: ['event_calendar', 'crm_manual'],
};

/**
 * Run one project's workflow. Idempotent per (kind, project, date) unless forced; guarded by a lock so
 * concurrent runs cannot overlap; every step is isolated so one failing source does not stop the rest.
 */
export async function runProject(db: Db, projectId: string, kind: RunKind, opts: RunOptions) {
  const now = opts.now ?? new Date();
  const root = opts.root ?? repoRoot();
  const log = opts.log ?? ((m: string) => console.log(`[${projectId}] ${m}`));
  const global = loadGlobalConfig(root);
  if (!global.projects.find((p) => p.id === projectId)?.enabled) return { status: 'skipped' as const, reason: 'project disabled in config/global.yaml' };
  const config: ProjectConfig = loadProjectConfig(projectId, root);
  if (config.status === 'disabled' || config.status === 'paused') return { status: 'skipped' as const, reason: `project status ${config.status}` };

  const holder = randomUUID();
  const lockName = `run:${projectId}`;
  if (!(await acquireLock(db, lockName, holder))) return { status: 'skipped' as const, reason: 'another run holds the project lock' };
  let runId: string | null = null;
  try {
    const day = now.toISOString().slice(0, 10);
    const baseKey = kind === 'analysis' ? `${day}:${now.toISOString().slice(11, 16)}` : day;
    // Idempotent per day: skip only if today's latest run fully succeeded. Partial/failed runs retry automatically.
    const [existing] = await db.query<{ id: string; status: string }>(
      "select id, status from runs where kind = $1 and project_id = $2 and (run_key = $3 or run_key like $3 || ':%') order by started_at desc limit 1",
      [kind, projectId, baseKey]);
    if (existing?.status === 'succeeded' && !opts.force) return { status: 'skipped' as const, reason: `already succeeded for ${baseKey} (use --force to rerun)`, runId: existing.id };
    const runKey = existing ? `${baseKey}:${opts.force ? 'force' : 'retry'}-${now.getTime()}` : baseKey;
    [{ id: runId }] = await db.query<{ id: string }>("insert into runs (project_id, kind, run_key, trigger, status, started_at) values ($1, $2, $3, $4, 'running', $5) returning id",
      [projectId, kind, runKey, opts.trigger, now]);
    await syncAll(db, root);

    const ctx: RunContext = { db, projectId, config, root, now, runId, env: opts.env ?? process.env, fetch: opts.fetch ?? fetch, log };
    const steps: Step[] = [];
    const step = async (name: string, fn: () => Promise<string | void>) => {
      const t0 = Date.now();
      log(`→ ${name} …`); // live progress in the Actions log
      try {
        // a single stuck source must not hold the whole run: cap each step (default 8 minutes)
        const capMs = Number(process.env.SEO_STEP_TIMEOUT_MS ?? 480_000);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const message = (await Promise.race([
          fn(),
          new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`step timed out after ${Math.round(capMs / 1000)} s`)), capMs); }),
        ]).finally(() => clearTimeout(timer))) ?? undefined;
        steps.push({ name, status: 'ok', message, ms: Date.now() - t0 });
        log(`✓ ${name} (${Date.now() - t0} ms)`);
      } catch (e) {
        const message = (e as Error).message.replace(/(key|token|secret)=\S+/gi, '$1=[redacted]').slice(0, 400);
        steps.push({ name, status: 'failed', message, ms: Date.now() - t0 });
        log(`step ${name} failed: ${message}`);
      }
    };

    // 06:00 collect
    for (const id of CADENCE[kind]) {
      const c = getConnector(id);
      if (!c) continue;
      const blocker = c.blocker(ctx);
      const enabled = blocker !== 'disabled in config';
      if (blocker) {
        await setConnectorStatus(db, projectId, id, { enabled, status: enabled ? 'missing_credentials' : 'disabled', message: blocker });
        steps.push({ name: `collect:${id}`, status: 'skipped', message: blocker, ms: 0 });
        continue;
      }
      await step(`collect:${id}`, async () => {
        try {
          const r = await c.collect(ctx);
          if (r.signals?.length) {
            const s = await ingestSignals(db, projectId, r.signals);
            r.message = `${r.message ?? ''} signals: +${s.inserted.length} new, ${s.duplicates} dup, ${s.rejected.length} rejected`.trim();
          }
          await setConnectorStatus(db, projectId, id, { enabled: true, status: 'ok', message: r.message ?? null, success: true, latestDataDate: r.latestDataDate ?? null });
          return r.message;
        } catch (e) {
          await setConnectorStatus(db, projectId, id, { enabled: true, status: 'error', message: (e as Error).message.slice(0, 300) });
          throw e;
        }
      });
    }
    // registry entries not in this cadence still get a status row so the dashboard can show them
    for (const c of listConnectors()) {
      await db.query(`insert into connector_status (project_id, connector, enabled, status, message) values ($1, $2, $3, $4, $5) on conflict do nothing`,
        [projectId, c.meta.id, c.blocker(ctx) !== 'disabled in config', c.blocker(ctx) === 'disabled in config' ? 'disabled' : 'never_run', c.blocker(ctx)]);
    }
    if (kind === 'weekly') await step('inspect:url_sample', async () => {
      const urls = (await db.query<{ url: string }>("select distinct url from page_audits where run_id = $1 and status = 200 and page_type in ('home', 'product', 'collection_hub') limit 20", [runId])).map((r) => r.url);
      return JSON.stringify(await inspectSample(ctx, urls));
    });

    // 06:30 analyze
    if (kind !== 'weekly') {
      await step('demand:seeds', async () => JSON.stringify(await syncSeedKeywords(ctx)));
      await step('demand:catalog', async () => JSON.stringify(await syncCatalogKeywords(ctx)));
      await step('demand:observed', async () => JSON.stringify(await syncObservedQueries(ctx)));
      await step('experiments:evaluate', async () => JSON.stringify(await evaluateDueExperiments(ctx)));
      await step('opportunity:discover', async () => {
        const r = await runOpportunityDiscovery(ctx, { portfolioMonthlyAiCap: global.portfolio.monthly_ai_budget_usd, aiClient: opts.aiClient });
        return `${r.created.length} new ideas, ${r.aiCalls} AI calls, supply fit ${r.supplyFit}${r.notes.length ? `; ${r.notes.length} signals not relevant` : ''}`;
      });
    }
    // 07:00 drafts/backlog
    if (kind !== 'analysis') await step('backlog:from_audit', async () => JSON.stringify(await backlogFromAudit(ctx)));

    const failed = steps.filter((s) => s.status === 'failed').length;
    const status = failed === 0 ? 'succeeded' : failed === steps.filter((s) => s.status !== 'skipped').length ? 'failed' : 'partial';
    await db.query('update runs set status = $1, steps = $2::jsonb, finished_at = now() where id = $3', [status, j(steps), runId]);

    // 07:30-08:00 report
    let markdown: string | null = null;
    if (kind !== 'weekly') {
      const report = await buildDailyReport(db, projectId, config, kind === 'daily' ? runId : await latestDailyRun(db, projectId), now);
      markdown = reportMarkdown(report, config);
      const through = Object.values(report.dataThrough).filter(Boolean).sort().pop() ?? null;
      await saveReport(db, projectId, 'daily_project', report.reportDate, markdown, report, runId, through);
    }
    return { status, runId, steps, markdown };
  } catch (e) {
    if (runId) await db.query("update runs set status = 'failed', error = $1, finished_at = now() where id = $2", [(e as Error).message.slice(0, 500), runId]);
    throw e;
  } finally {
    await releaseLock(db, lockName, holder);
  }
}

async function latestDailyRun(db: Db, projectId: string) {
  const [r] = await db.query<{ id: string }>("select id from runs where project_id = $1 and kind = 'daily' and status in ('succeeded', 'partial') order by started_at desc limit 1", [projectId]);
  return r?.id ?? null;
}

/** Process dashboard "run analysis now" requests (from a dispatched workflow or the daily run). */
export async function processRunRequests(db: Db, opts: RunOptions) {
  const reqs = await db.query<{ id: string; project_id: string; kind: 'analysis' | 'daily' }>("select id, project_id, kind from run_requests where status in ('queued', 'dispatched') order by requested_at limit 5");
  const out = [];
  for (const r of reqs) {
    await db.query("update run_requests set status = 'running' where id = $1", [r.id]);
    try {
      const res = await runProject(db, r.project_id, r.kind, { ...opts, trigger: 'dashboard', force: r.kind === 'daily' });
      await db.query("update run_requests set status = 'done', note = $2 where id = $1", [r.id, `${res.status}`]);
      out.push({ id: r.id, status: res.status });
    } catch (e) {
      await db.query("update run_requests set status = 'failed', note = $2 where id = $1", [r.id, (e as Error).message.slice(0, 300)]);
      out.push({ id: r.id, status: 'failed' });
    }
  }
  return out;
}

export { readProjectYaml };
