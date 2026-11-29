import Link from 'next/link';
import { requireProject } from '@/lib/server';
import { TopBar } from '../../ui';

const TABS = [
  ['', 'Overview'], ['keywords', 'Keyword map'], ['ideas', 'Opportunity inbox'], ['actions', 'Actions & experiments'],
  ['knowledge', 'Knowledge base'], ['signals', 'Signal feed'], ['leads', 'Leads & sales'], ['health', 'System health'],
] as const;

export default async function ProjectLayout({ children, params }: { children: React.ReactNode; params: Promise<{ project: string }> }) {
  const { project } = await params;
  const { user, config } = await requireProject(project, 'read');
  return (
    <>
      <TopBar user={user} project={{ id: project, name: config.name }} />
      <nav className="tabs">
        {TABS.map(([href, label]) => <Link key={href} href={`/p/${project}${href ? `/${href}` : ''}`}>{label}</Link>)}
        <span style={{ flex: 1 }} />
        <span className="small muted">
          Site <a href={config.site_url} rel="noreferrer">{new URL(config.site_url).host}</a> · brand &quot;{config.brand_name}&quot; {config.brand_name_is_final ? '' : '(provisional)'} · {config.markets.join(' ')} · {config.languages.join('/')}
        </span>
      </nav>
      <main>{children}</main>
    </>
  );
}
