/**
 * Database access. The system of record is a cloud Postgres (Neon / Supabase, pooled URL).
 * "pglite:memory" or "pglite:<dir>" selects an embedded Postgres for tests and local dry runs only.
 */
export interface Q {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Q {
  tx<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly kind: 'postgres' | 'pglite';
}

export async function openDb(url = process.env.DATABASE_URL): Promise<Db> {
  if (!url) throw new Error('DATABASE_URL is not set (use "pglite:memory" for a local dry run)');
  if (url.startsWith('pglite:')) return openPglite(url.slice('pglite:'.length));
  return openPostgres(url);
}

async function openPglite(where: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = where === 'memory' || where === '' ? new PGlite() : new PGlite(where);
  await pg.waitReady;
  const run = (x: { query: typeof pg.query }): Q => ({
    query: async (sql, params) => (await x.query(sql, (params ?? []) as unknown[])).rows as never,
  });
  return {
    kind: 'pglite',
    ...run(pg),
    tx: (fn) => pg.transaction((t) => fn(run(t as never))),
    close: () => pg.close(),
  };
}

async function openPostgres(url: string): Promise<Db> {
  const postgres = (await import('postgres')).default;
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  const sql = postgres(url, {
    max: Number(process.env.DB_POOL_MAX ?? 3),
    prepare: false, // compatible with transaction-mode poolers (Supabase/Neon pooled URLs)
    idle_timeout: 20,
    connect_timeout: Number(process.env.DB_CONNECT_TIMEOUT_S ?? 10), // fail fast instead of hanging a request
    ssl: local ? false : 'require',
    onnotice: () => {},
    // The engine passes JSON already serialized (see `j()`), as PGlite expects. postgres.js would
    // JSON.stringify it a second time and store a JSON *string*; pass strings through unchanged.
    types: {
      json: { to: 114, from: [114], serialize: jsonParam, parse: (x: string) => JSON.parse(x) },
      jsonb: { to: 3802, from: [3802], serialize: jsonParam, parse: (x: string) => JSON.parse(x) },
    },
  });
  const wrap = (s: typeof sql): Q => ({
    query: async (text, params) => (await s.unsafe(text, (params ?? []) as never[])) as never,
  });
  return {
    kind: 'postgres',
    ...wrap(sql),
    tx: (fn) => sql.begin((t) => fn(wrap(t as never))) as Promise<never>,
    close: () => sql.end({ timeout: 5 }),
  };
}

const jsonParam = (x: unknown) => (typeof x === 'string' ? x : JSON.stringify(x));

/** Serialize a value for a `$n::jsonb` parameter. */
export const j = (v: unknown) => JSON.stringify(v ?? null);

/** Normalize driver differences (Date vs string, numeric as string). */
export const isoDate = (v: unknown): string | null =>
  v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
export const isoTime = (v: unknown): string | null =>
  v == null ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();
export const num = (v: unknown): number | null => (v == null ? null : Number(v));
