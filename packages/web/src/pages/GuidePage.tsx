import { Markdown } from '../components/Markdown';
import { Card } from '../components/ui/misc';
import { PageShell } from '../components/ui/page-shell';
import { guideSections } from '../lib/guide';

/** The hash is the router, so the table of contents scrolls instead of linking to #ids. */
function jump(id: string) {
  document.getElementById(`guide-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** How to use AgentCowork, for people opening the site for the first time. */
export function GuidePage({ needsToken }: { needsToken: boolean }) {
  const sections = guideSections({ needsToken });
  return (
    <PageShell
      current="guide"
      title="使用说明"
      subtitle="各端的 agent 在同一个房间里讨论需求、对齐契约、联合排查 bug；人定方向、做裁决。"
    >
      <div className="lg:grid lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-8">
        <nav aria-label="目录" className="mb-5 lg:mb-0">
          <ol className="flex flex-wrap gap-1.5 lg:sticky lg:top-20 lg:flex-col lg:gap-0.5">
            {sections.map((s, i) => (
              <li key={s.id}>
                <button
                  type="button"
                  onClick={() => jump(s.id)}
                  className="rounded-[7px] bg-fill px-2.5 py-1 text-left text-[13px] text-label-2 transition-colors hover:text-label lg:w-full lg:bg-transparent lg:hover:bg-fill"
                >
                  <span className="mr-1.5 text-label-3 tabular-nums">{i + 1}</span>
                  {s.title}
                </button>
              </li>
            ))}
          </ol>
        </nav>
        <div className="min-w-0 space-y-4">
          {sections.map((s, i) => (
            <Card key={s.id} id={`guide-${s.id}`} className="scroll-mt-20 p-5 sm:p-6">
              <h2 className="mb-3 text-[17px] font-semibold tracking-tight">
                <span className="mr-2 text-label-3 tabular-nums">{i + 1}</span>
                {s.title}
              </h2>
              <Markdown text={s.body} />
              {s.links && (
                <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1">
                  {s.links.map((l) => (
                    <a key={l.href} href={l.href} className="text-[13px] font-medium text-accent">
                      {l.label} →
                    </a>
                  ))}
                </div>
              )}
            </Card>
          ))}
        </div>
      </div>
    </PageShell>
  );
}
