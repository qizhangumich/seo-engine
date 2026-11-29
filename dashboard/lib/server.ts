import { cookies, headers } from 'next/headers';
import { redirect, notFound } from 'next/navigation';
import { openDb, userFromSession, authorize, AuthError, type Db, type User, type ProjectConfig } from '@seo/shared';

const g = globalThis as unknown as { __seoDb?: Promise<Db> };

/** One pooled connection per server instance. The dashboard never runs migrations (CI does). */
export function db(): Promise<Db> {
  if (!g.__seoDb) g.__seoDb = openDb(process.env.DATABASE_URL);
  return g.__seoDb;
}

export const SESSION_COOKIE = 'seo_session';

/**
 * Owner's choice (2026-11-29): the app login can be switched off with DASHBOARD_AUTH=off. Every visitor
 * is then treated as the owner, so access control must come from the hosting layer
 * (Vercel Deployment Protection) or from keeping the URL private.
 */
export const authDisabled = () => process.env.DASHBOARD_AUTH === 'off';
const OPEN_ACCESS_OWNER: User = { id: '00000000-0000-0000-0000-000000000000', email: 'owner (app login off)', role: 'owner' };

export async function currentUser(): Promise<User | null> {
  if (authDisabled()) return OPEN_ACCESS_OWNER;
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return userFromSession(await db(), token);
}

export async function requireUser(): Promise<User> {
  const u = await currentUser();
  if (!u) redirect('/login');
  return u;
}

export async function clientIp(): Promise<string> {
  const h = await headers();
  return (h.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
}

/** Authorize a project read or write. Unauthorized -> login; forbidden -> 404 (do not reveal existence). */
export async function requireProject(projectId: string, mode: 'read' | 'write'): Promise<{ user: User; db: Db; config: ProjectConfig }> {
  const d = await db();
  const user = await currentUser();
  try {
    await authorize(d, user, projectId, mode);
  } catch (e) {
    if (e instanceof AuthError && e.code === 'unauthenticated') redirect('/login');
    if (mode === 'write') throw new Error('forbidden');
    notFound();
  }
  const [p] = await d.query<{ config: ProjectConfig; status: string }>('select config, status from projects where id = $1', [projectId]);
  if (!p || p.status === 'disabled') notFound();
  return { user: user!, db: d, config: p.config };
}

export const fmtNum = (v: number | null | undefined, digits = 0) => (v == null ? 'unknown' : v.toLocaleString('en-US', { maximumFractionDigits: digits }));
export const fmtPct = (v: number | null | undefined) => (v == null ? 'unknown' : `${(v * 100).toFixed(1)}%`);
export const fmtChange = (v: number | null | undefined) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(0)}%`);
export const ymd = (v: unknown) => (v == null ? '—' : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
export const ts = (v: unknown) => (v == null ? '—' : (v instanceof Date ? v : new Date(String(v))).toISOString().replace('T', ' ').slice(0, 16) + ' UTC');
