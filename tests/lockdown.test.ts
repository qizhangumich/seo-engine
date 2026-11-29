import { describe, it, expect } from 'vitest';
import { openDb } from '@seo/shared';
import { migrate, splitSql } from '@seo/shared/db/migrate';

describe('hosted-Postgres lockdown (Supabase Data API)', () => {
  it('every public table has row-level security after migrations', async () => {
    const db = await openDb('pglite:memory');
    await migrate(db);
    const open = await db.query<{ relname: string }>(
      "select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity");
    expect(open.map((r) => r.relname).filter((n) => n !== 'schema_migrations')).toEqual([]);
    await db.close();
  });

  it('API roles that Supabase grants by default end up with no access', async () => {
    const db = await openDb('pglite:memory');
    // simulate Supabase defaults: anon/authenticated roles with default grants on the public schema
    await db.query('create role anon nologin');
    await db.query('create role authenticated nologin');
    await db.query('grant usage on schema public to anon, authenticated');
    await db.query('alter default privileges in schema public grant all on tables to anon, authenticated');
    await migrate(db);
    await db.query("insert into projects (id, name, status) values ('01-watches', 'x', 'pilot')");
    for (const role of ['anon', 'authenticated']) {
      await expect(db.tx(async (q) => { await q.query(`set local role ${role}`); return q.query('select * from projects'); })).rejects.toThrow(/permission denied/);
    }
    // the owner connection used by the engine is unaffected
    expect(await db.query('select id from projects')).toHaveLength(1);
    await db.close();
  });

  it('splits statements but keeps DO blocks intact', () => {
    expect(splitSql("create table a (x int);\n-- c\ndo $$ begin perform 1; perform 2; end $$;\nselect 1;")).toEqual([
      'create table a (x int)', 'do $$ begin perform 1; perform 2; end $$', 'select 1',
    ]);
  });
});
