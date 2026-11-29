import { db } from '@/lib/server';

export const dynamic = 'force-dynamic';

/**
 * Unauthenticated liveness check for deployment diagnostics. Reports only whether the database
 * answers and what KIND of connection string is configured — never the host, user or password.
 */
function connectionKind(url: string | undefined) {
  if (!url) return 'missing';
  if (url.startsWith('pglite:')) return 'pglite';
  try {
    const u = new URL(url);
    if (u.hostname.endsWith('.pooler.supabase.com')) return u.port === '6543' ? 'supabase_transaction_pooler' : 'supabase_session_pooler';
    if (/^db\.[a-z0-9]+\.supabase\.co$/.test(u.hostname)) return 'supabase_direct_ipv6_only';
    return 'other_postgres';
  } catch {
    return 'unparseable';
  }
}

/** Runs 8 queries in parallel (as dashboard pages do) with a 15 s cap, to detect pooler hangs. */
async function concurrencyProbe() {
  const t0 = Date.now();
  try {
    const d = await db();
    const all = Promise.all(Array.from({ length: 8 }, (_, i) => d.query<{ n: number }>('select $1::int as n', [i])));
    const rows = await Promise.race([all, new Promise<never>((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), 15_000))]);
    return Response.json({ concurrent: 'ok', results: rows.length, ms: Date.now() - t0 });
  } catch (e) {
    return Response.json({ concurrent: 'error', error: (e as { code?: string }).code ?? 'unknown', ms: Date.now() - t0 }, { status: 503 });
  }
}

/** Shape of the connection string without any secret: parameter names, user format, port, db name. */
function connectionShape(url: string | undefined) {
  try {
    const u = new URL(url ?? '');
    return {
      params: [...u.searchParams.keys()],
      user_format: /^postgres\.[a-z0-9]+$/.test(decodeURIComponent(u.username)) ? 'postgres.<project-ref>' : u.username === 'postgres' ? 'postgres' : 'other',
      port: u.port || null,
      database: u.pathname.slice(1) || null,
    };
  } catch {
    return null;
  }
}

export async function GET(req: Request) {
  if (new URL(req.url).searchParams.has('concurrent')) return concurrencyProbe();
  const t0 = Date.now();
  const kind = connectionKind(process.env.DATABASE_URL);
  const shape = connectionShape(process.env.DATABASE_URL);
  let step = 'connect';
  try {
    const d = await db();
    step = 'select_1';
    await Promise.race([d.query('select 1'), new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), 12_000))]);
    step = 'schema_migrations';
    const [m] = await d.query<{ n: number }>('select count(*)::int as n from schema_migrations');
    return Response.json({ db: 'ok', connection: kind, shape, migrations: m.n, ms: Date.now() - t0, region: process.env.VERCEL_REGION ?? null });
  } catch (e) {
    const err = e as { code?: string; name?: string; message?: string };
    // Postgres server messages do not contain credentials; strip anything URL-like just in case.
    const message = (err.message ?? '').replace(/\S+:\/\/\S+/g, '[url]').slice(0, 200);
    return Response.json({ db: 'error', step, connection: kind, shape, error: err.code ?? err.name ?? 'unknown', message, ms: Date.now() - t0, region: process.env.VERCEL_REGION ?? null }, { status: 503 });
  }
}
