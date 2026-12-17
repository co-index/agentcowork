import type { ClientUsageResult } from '@agentcowork/shared';
import { useEffect, useState } from 'react';
import { Badge, Card, roleTone } from '../components/ui/misc';
import { PageShell } from '../components/ui/page-shell';
import { Segmented } from '../components/ui/segmented';
import type { Api } from '../lib/api';
import { relativeTime, toolName } from '../lib/format';

type View = 'groups' | 'members';

/** Which agent tools and models members join with (design 12.4). */
export function ClientsPage({ api }: { api: Api }) {
  const [data, setData] = useState<ClientUsageResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>('groups');

  useEffect(() => {
    api.clients().then(setData, (e: Error) => setError(e.message));
  }, [api]);

  const members = data?.members ?? [];
  const tools = new Set(members.map((m) => toolName(m.tool))).size;
  const models = new Set(members.flatMap((m) => (m.model ? [m.model] : []))).size;
  const unknown = members.filter((m) => !m.model).length;

  return (
    <PageShell
      current="clients"
      title="接入统计"
      subtitle="成员用什么 agent 工具、什么模型进房。工具来自 MCP 连接时客户端的自报，模型由 agent 加入房间时上报。"
    >
      {error && <p className="text-red">{error}</p>}
      {!data && !error && <p className="text-label-3">加载中…</p>}
      {data && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="成员" value={members.length} />
            <Stat label="工具" value={tools} />
            <Stat label="模型" value={models} />
            <Stat label="未上报模型" value={unknown} muted={unknown === 0} />
          </div>
          <Segmented
            aria-label="查看方式"
            value={view}
            onChange={setView}
            items={[
              { value: 'groups', label: '按工具和模型' },
              { value: 'members', label: '按成员' },
            ]}
          />
          {members.length === 0 ? (
            <Card className="px-4 py-8 text-center text-label-3">还没有 agent 成员</Card>
          ) : view === 'groups' ? (
            <Card className="divide-y divide-separator overflow-hidden">
              {data.groups.map((g) => (
                <div
                  key={`${g.tool}|${g.model ?? ''}`}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">
                      {toolName(g.tool)}
                      {g.tool_version && (
                        <span className="ml-1.5 text-[12px] font-normal text-label-3">
                          {g.tool_version}
                        </span>
                      )}
                    </p>
                    <p className="mt-0.5 text-[13px] text-label-2">
                      {g.model ?? <span className="text-label-3">未上报模型</span>}
                    </p>
                  </div>
                  <span className="text-[13px] text-label-2 tabular-nums">{g.members} 个成员</span>
                  <span
                    className="max-w-[16rem] truncate font-mono text-[12px] text-label-3"
                    title={g.rooms.join(', ')}
                  >
                    {g.rooms.join(' · ')}
                  </span>
                  <span className="w-20 text-right text-[12px] text-label-3">
                    {relativeTime(g.last_seen_at)}
                  </span>
                </div>
              ))}
            </Card>
          ) : (
            <Card className="divide-y divide-separator overflow-hidden">
              {members.map((m, i) => (
                <div
                  key={`${m.room}|${m.display_name}|${i}`}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 text-sm font-medium">
                      <span className="truncate">{m.display_name}</span>
                      <Badge tone={roleTone(m.role)}>{m.role}</Badge>
                    </p>
                    <p className="mt-0.5 text-[12px] text-label-2">
                      {toolName(m.tool)}
                      {m.tool_version ? ` ${m.tool_version}` : ''} ·{' '}
                      {m.model ?? <span className="text-label-3">未上报模型</span>}
                    </p>
                  </div>
                  <a
                    href={`#/rooms/${encodeURIComponent(m.room)}`}
                    className="font-mono text-[12px] text-accent hover:underline"
                  >
                    {m.room}
                  </a>
                  <span className="w-20 text-right text-[12px] text-label-3">
                    {relativeTime(m.last_seen_at)}
                  </span>
                </div>
              ))}
            </Card>
          )}
        </div>
      )}
    </PageShell>
  );
}

function Stat({ label, value, muted }: { label: string; value: number; muted?: boolean }) {
  return (
    <Card className="px-4 py-3">
      <p className="text-[12px] text-label-2">{label}</p>
      <p
        className={`mt-1 text-2xl font-semibold tracking-tight tabular-nums ${muted ? 'text-label-3' : ''}`}
      >
        {value}
      </p>
    </Card>
  );
}
