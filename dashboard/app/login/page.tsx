import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { login } from '@seo/shared';
import { db, clientIp, SESSION_COOKIE } from '@/lib/server';

async function signIn(formData: FormData) {
  'use server';
  const email = String(formData.get('email') ?? '').slice(0, 200);
  const password = String(formData.get('password') ?? '').slice(0, 200);
  let r: Awaited<ReturnType<typeof login>>;
  try {
    r = await login(await db(), email, password, await clientIp());
  } catch (e) {
    console.error('login: database unavailable', (e as { code?: string }).code ?? (e as Error).name);
    redirect('/login?e=unavailable');
  }
  if ('error' in r) redirect(`/login?e=${r.error}`);
  (await cookies()).set(SESSION_COOKIE, r.token, {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/', expires: r.expiresAt,
  });
  redirect('/');
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ e?: string }> }) {
  const { e } = await searchParams;
  return (
    <main style={{ maxWidth: 380, marginTop: 80 }}>
      <h1>SEO Engine</h1>
      <p className="muted small">Private, authenticated dashboard. Not indexed.</p>
      {e && <p className="notice">{e === 'rate_limited' ? 'Too many attempts. Try again in 15 minutes.'
        : e === 'unavailable' ? 'The database is unreachable. Check DATABASE_URL in Vercel (use the Supabase pooler string) and /api/health.'
        : 'Invalid email or password.'}</p>}
      <form action={signIn} className="stack">
        <input name="email" type="email" placeholder="Email" autoComplete="username" required />
        <input name="password" type="password" placeholder="Password" autoComplete="current-password" required minLength={12} />
        <button className="primary" type="submit">Sign in</button>
      </form>
    </main>
  );
}
