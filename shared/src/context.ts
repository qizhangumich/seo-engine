import type { Db } from './db';
import type { ProjectConfig } from './config';

export interface RunContext {
  db: Db;
  projectId: string;
  config: ProjectConfig;
  root: string;
  now: Date;
  runId: string | null;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  log: (msg: string, detail?: unknown) => void;
}

export const today = (ctx: { now: Date }) => ctx.now.toISOString().slice(0, 10);
export const daysAgo = (ctx: { now: Date }, n: number) => new Date(ctx.now.getTime() - n * 86_400_000).toISOString().slice(0, 10);
