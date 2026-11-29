import { createHash, randomBytes, scrypt as _scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Q } from './db';

const scrypt = promisify(_scrypt) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const N = 16384, R = 8, P = 1, LEN = 32;

export type Role = 'owner' | 'editor' | 'viewer';
export interface User { id: string; email: string; role: Role }

export async function hashPassword(pw: string): Promise<string> {
  if (pw.length < 12) throw new Error('password must be at least 12 characters');
  const salt = randomBytes(16);
  const h = await scrypt(pw, salt, LEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${h.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const SESSION_HOURS = 12;
const MAX_FAILS_PER_EMAIL = 5, MAX_FAILS_PER_IP = 20, WINDOW_MIN = 15;

/** Reset a password (admin workflow). Ends all of that user's sessions. */
export async function resetPassword(q: Q, email: string, password: string): Promise<boolean> {
  const r = await q.query<{ id: string }>('update users set password_hash = $2 where email = $1 returning id', [email.trim().toLowerCase(), await hashPassword(password)]);
  if (!r[0]) return false;
  await q.query('delete from sessions where user_id = $1', [r[0].id]);
  await q.query("insert into audit_log (actor, action, entity, entity_id) values ('cli', 'reset_password', 'user', $1)", [r[0].id]);
  return true;
}

export async function createUser(q: Q, email: string, password: string, role: Role, projects: string[] = []) {
  const [u] = await q.query<{ id: string }>(
    'insert into users (email, password_hash, role) values ($1, $2, $3) returning id',
    [email.trim().toLowerCase(), await hashPassword(password), role]);
  for (const p of projects) await q.query('insert into user_projects (user_id, project_id) values ($1, $2)', [u.id, p]);
  await q.query("insert into audit_log (actor, action, entity, entity_id, detail) values ('cli', 'create', 'user', $1, $2::jsonb)",
    [u.id, JSON.stringify({ role, projects })]);
  return u.id;
}

/** Returns a session token (only its hash is stored) or a reason. Rate-limited per email and per IP. */
export async function login(q: Q, email: string, password: string, ip: string): Promise<{ token: string; expiresAt: Date } | { error: 'rate_limited' | 'invalid' }> {
  const e = sha(email.trim().toLowerCase()), i = sha(`ip:${ip}`);
  const [c] = await q.query<{ by_email: number; by_ip: number }>(
    `select count(*) filter (where email_hash = $1)::int as by_email, count(*) filter (where ip_hash = $2)::int as by_ip
       from login_attempts where not ok and at > now() - ($3 || ' minutes')::interval`, [e, i, String(WINDOW_MIN)]);
  if (c.by_email >= MAX_FAILS_PER_EMAIL || c.by_ip >= MAX_FAILS_PER_IP) return { error: 'rate_limited' };
  const [u] = await q.query<{ id: string; password_hash: string; disabled: boolean }>(
    'select id, password_hash, disabled from users where email = $1', [email.trim().toLowerCase()]);
  // always run one hash to keep timing similar for unknown users
  const ok = u && !u.disabled ? await verifyPassword(password, u.password_hash) : (await verifyPassword(password, DUMMY), false);
  await q.query('insert into login_attempts (email_hash, ip_hash, ok) values ($1, $2, $3)', [e, i, ok]);
  if (!ok) return { error: 'invalid' };
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3_600_000);
  await q.query('insert into sessions (token_hash, user_id, expires_at) values ($1, $2, $3)', [sha(token), u.id, expiresAt]);
  await q.query("insert into audit_log (actor, action, entity, entity_id) values ($1, 'login', 'session', null)", [u.id]);
  return { token, expiresAt };
}
const DUMMY = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

export async function userFromSession(q: Q, token: string | undefined | null): Promise<User | null> {
  if (!token || token.length > 100) return null;
  const [u] = await q.query<User>(
    `select u.id, u.email, u.role from sessions s join users u on u.id = s.user_id
      where s.token_hash = $1 and s.expires_at > now() and not u.disabled`, [sha(token)]);
  return u ?? null;
}

export async function logout(q: Q, token: string) {
  await q.query('delete from sessions where token_hash = $1', [sha(token)]);
}

/** Project-level authorization. Owners see all projects; others only assigned ones. */
export async function canAccessProject(q: Q, user: User, projectId: string): Promise<boolean> {
  if (user.role === 'owner') {
    const [p] = await q.query('select 1 from projects where id = $1', [projectId]);
    return Boolean(p);
  }
  const [r] = await q.query('select 1 from user_projects where user_id = $1 and project_id = $2', [user.id, projectId]);
  return Boolean(r);
}

export const canWrite = (user: User) => user.role === 'owner' || user.role === 'editor';

export async function accessibleProjects(q: Q, user: User): Promise<{ id: string; name: string; status: string }[]> {
  return user.role === 'owner'
    ? q.query('select id, name, status from projects order by id')
    : q.query('select p.id, p.name, p.status from projects p join user_projects up on up.project_id = p.id where up.user_id = $1 order by p.id', [user.id]);
}

export class AuthError extends Error {
  constructor(public code: 'unauthenticated' | 'forbidden') { super(code); }
}

/** Throwing guard used by every dashboard read and write. */
export async function authorize(q: Q, user: User | null, projectId: string, mode: 'read' | 'write'): Promise<User> {
  if (!user) throw new AuthError('unauthenticated');
  if (!(await canAccessProject(q, user, projectId))) throw new AuthError('forbidden');
  if (mode === 'write' && !canWrite(user)) throw new AuthError('forbidden');
  return user;
}
