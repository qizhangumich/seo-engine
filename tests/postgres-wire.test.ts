import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { openDb, type Db } from '@seo/shared';
import { migrate, splitSql } from '@seo/shared/db/migrate';
import { runProject } from '../orchestrator/scheduler';
import { runPortfolio } from '../orchestrator/portfolio_brain';
import { NOW, ROOT, fixtureFetch } from './helpers';

/**
 * Same code path as production: the postgres.js driver over the Postgres wire protocol
 * (served locally by PGlite). Guards driver-specific behaviour such as JSON encoding.
 */
let pg: PGlite, server: PGLiteSocketServer, db: Db;
const PORT = 54330;

beforeAll(async () => {
  pg = await PGlite.create();
  server = new PGLiteSocketServer({ db: pg, port: PORT, host: '127.0.0.1' });
  await server.start();
  db = await openDb(`postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`);
  expect(db.kind).toBe('postgres');
  await migrate(db);
});
afterAll(async () => {
  await db?.close();
  await server?.stop();
  await pg?.close();
});

describe('cloud driver (postgres.js over the wire)', () => {
  it('stores jsonb as objects, not JSON strings', async () => {
    await db.query("insert into connectors (id, metadata) values ('wire_test', $1::jsonb)", [JSON.stringify({ kind: 'x', env: ['A'] })]);
    const [r] = await db.query<{ metadata: { env: string[] }; t: string }>("select metadata, jsonb_typeof(metadata) t from connectors where id = 'wire_test'");
    expect(r.t).toBe('object');
    expect(r.metadata.env).toEqual(['A']);
  });

  it('a full daily run produces ideas, a structured report and a portfolio summary', async () => {
    const r = await runProject(db, '01-watches', 'daily', { trigger: 'test', now: NOW, env: {}, fetch: fixtureFetch, root: ROOT, log: () => {} });
    expect(r.status).toBe('succeeded');
    const [ideas] = await db.query<{ n: number }>("select count(*)::int n from ideas where project_id = '01-watches'");
    expect(ideas.n).toBeGreaterThan(0);
    const [rep] = await db.query<{ data: { kpis: unknown[] }; t: string }>("select data, jsonb_typeof(data) t from reports where kind = 'daily_project'");
    expect(rep.t).toBe('object');
    expect(Array.isArray(rep.data.kpis)).toBe(true);
    const [run] = await db.query<{ t: string }>("select jsonb_typeof(steps) t from runs where id = $1", [(r as { runId: string }).runId]);
    expect(run.t).toBe('array');
    expect(await runPortfolio(db, NOW, ROOT)).toContain('## 01-watches');
  });

  it('migration 0003 repairs values stored as JSON strings', async () => {
    await db.query("insert into connectors (id, metadata) values ('broken', to_jsonb('{\"kind\":\"y\"}'::text))");
    const sql = readFileSync(path.join(ROOT, 'shared/src/db/migrations/0003_repair_json_strings.sql'), 'utf8');
    for (const s of splitSql(sql)) await db.query(s);
    const [r] = await db.query<{ t: string; metadata: { kind: string } }>("select jsonb_typeof(metadata) t, metadata from connectors where id = 'broken'");
    expect(r).toEqual({ t: 'object', metadata: { kind: 'y' } });
  });
});
