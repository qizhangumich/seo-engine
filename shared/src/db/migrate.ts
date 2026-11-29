import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Db } from './index';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

/** Apply pending SQL migrations in order; each in its own transaction. Idempotent. */
export async function migrate(db: Db): Promise<string[]> {
  await db.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  const done = new Set((await db.query<{ name: string }>('select name from schema_migrations')).map((r) => r.name));
  const applied: string[] = [];
  for (const f of readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    const text = readFileSync(path.join(DIR, f), 'utf8');
    await db.tx(async (q) => {
      for (const stmt of splitSql(text)) await q.query(stmt);
      await q.query('insert into schema_migrations (name) values ($1)', [f]);
    });
    applied.push(f);
  }
  return applied;
}

/** Split on semicolons at statement ends (our migrations contain no functions or quoted semicolons). */
function splitSql(text: string): string[] {
  return text
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}
