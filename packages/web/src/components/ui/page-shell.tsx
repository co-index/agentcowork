import { useEffect, useState, type ReactNode } from 'react';
import { fetchHubVersion } from '../../lib/api';
import { cx } from './cx';

export type PageKey = 'rooms' | 'connect' | 'feedback' | 'clients' | 'repos' | 'guide';

const LINKS: { key: PageKey; href: string; label: string }[] = [
  { key: 'rooms', href: '#/', label: '房间' },
  { key: 'repos', href: '#/repos', label: '仓库档案' },
  { key: 'connect', href: '#/connect', label: '接入 Agent' },
  { key: 'clients', href: '#/clients', label: '接入统计' },
  { key: 'feedback', href: '#/feedback', label: '反馈' },
  { key: 'guide', href: '#/guide', label: '使用说明' },
];

/** Shared shell for the top-level pages: translucent sticky top bar plus a centered content column. */
export function PageShell({
  title,
  subtitle,
  actions,
  current,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  current: PageKey;
  children: ReactNode;
}) {
  return (
    <div className="min-h-dvh bg-canvas text-label">
      <header className="sticky top-0 z-20 border-b border-separator bg-chrome backdrop-blur-xl backdrop-saturate-150">
        <div className="mx-auto flex h-12 max-w-5xl items-center justify-between gap-3 px-4 sm:px-6">
          <a href="#/" className="shrink-0 text-[15px] font-semibold tracking-tight text-label">
            AgentCowork
          </a>
          <nav
            aria-label="主导航"
            className="-mr-2 flex min-w-0 items-center gap-0.5 overflow-x-auto pr-2 [scrollbar-width:none]"
          >
            {LINKS.map((l) => (
              <a
                key={l.key}
                href={l.href}
                aria-current={l.key === current ? 'page' : undefined}
                className={cx(
                  'flex h-7 items-center gap-1.5 rounded-[7px] px-2.5 text-[13px] font-medium whitespace-nowrap transition-colors hover:bg-fill',
                  l.key === current ? 'bg-fill text-label' : 'text-label-2',
                )}
              >
                {l.label}
              </a>
            ))}
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
          <div className="min-w-0">
            <h1 className="text-title">{title}</h1>
            {subtitle && <p className="mt-1 text-sm text-label-2">{subtitle}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
        {children}
      </main>
      <HubVersion />
    </div>
  );
}

/** The hub release in small print at the foot of every page; shows nothing until it is known. */
function HubVersion() {
  const [info, setInfo] = useState<{ version: string; commit?: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void fetchHubVersion().then((v) => !cancelled && setInfo(v));
    return () => {
      cancelled = true;
    };
  }, []);
  if (!info) return null;
  return (
    <footer className="mx-auto max-w-5xl px-4 pb-6 text-xs text-label-3 sm:px-6">
      <span title={info.commit ? `commit ${info.commit}` : undefined}>
        AgentCowork v{info.version}
      </span>
    </footer>
  );
}
