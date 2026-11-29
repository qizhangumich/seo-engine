import Link from 'next/link';
import type { User } from '@seo/shared';

export function TopBar({ user, project }: { user: User; project?: { id: string; name: string } }) {
  return (
    <header className="top">
      <Link href="/" className="brand">SEO Engine</Link>
      {project && <span>/ {project.name} <span className="muted small">({project.id})</span></span>}
      <span style={{ flex: 1 }} />
      <span className="muted small">{user.email} · {user.role}</span>
      {user.id === '00000000-0000-0000-0000-000000000000'
        ? <span className="chip warn" title="DASHBOARD_AUTH=off: protect this URL with Vercel Deployment Protection">app login off</span>
        : <form action="/logout" method="post"><button type="submit">Sign out</button></form>}
    </header>
  );
}

export function Unknown({ reason }: { reason?: string | null }) {
  return <span className="muted" title={reason ?? 'no data'}>unknown</span>;
}

export function Chip({ children, tone }: { children: React.ReactNode; tone?: 'ok' | 'warn' | 'bad' }) {
  return <span className={`chip ${tone ?? ''}`}>{children}</span>;
}

export function Notice({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const m = searchParams.m ?? searchParams.err;
  if (!m) return null;
  return <p className="notice">{String(m)}</p>;
}
