import * as Tooltip from '@radix-ui/react-tooltip';
import { useEffect, useReducer, type ReactElement } from 'react';
import { UserMinus } from 'lucide-react';
import type { DeliveryView } from '@agentcowork/shared';
import type { RoomDetail } from '../lib/api';
import {
  developmentBadge,
  developmentLine,
  isDevelopmentSeat,
  latestDeliveries,
} from '../lib/development';
import {
  ACTIVITY_LABELS,
  elapsedSince,
  offlineFor,
  STATUS_LABELS,
  memberDetails,
  toolLabel,
} from '../lib/format';
import { approvalInfo } from '../lib/approval';
import { listenerInfo } from '../lib/listener';
import { presenceInfo, presenceOf, type PresenceInfo } from '../lib/presence';
import { IconButton } from './ui/button';
import { cx } from './ui/cx';
import { Avatar, Badge, Dot, roleTone, type DotState } from './ui/misc';

type Member = RoomDetail['members'][number];

/** "正在监听", "处理中", "未在监听 · 25 分钟", "离线 3 小时". */
function presenceLabel(m: Member, info: PresenceInfo | null): string {
  if (info?.label) return info.label;
  if (m.status === 'offline') return offlineFor(m.last_seen_at);
  if (m.activity === 'idle') return `${ACTIVITY_LABELS.idle} · ${elapsedSince(m.last_seen_at)}`;
  if (m.activity) return ACTIVITY_LABELS[m.activity] ?? m.activity;
  return STATUS_LABELS[m.status] ?? m.status;
}

/** Render outside the scrollable sidebar so the full value fits even at narrow widths. */
function MemberTip({ text, children }: { text: string; children: ReactElement }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild tabIndex={0}>
        {children}
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side="right"
          sideOffset={8}
          collisionPadding={12}
          className="z-50 max-h-[var(--radix-tooltip-content-available-height)] max-w-[min(24rem,calc(100vw-24px))] overflow-auto rounded-control bg-elevated px-3 py-2 text-xs leading-5 whitespace-pre-wrap text-label shadow-pop [overflow-wrap:anywhere]"
        >
          {text}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/** Vertical member list for the room sidebar. */
export function Members({
  room,
  members,
  hostId,
  contractVersion = null,
  deliveries,
  onRemove,
}: {
  room: Pick<RoomDetail['room'], 'status' | 'stage'> & Partial<Pick<RoomDetail['room'], 'type'>>;
  members: RoomDetail['members'];
  hostId?: string;
  /** Current contract version on the board; null when the room has none. */
  contractVersion?: number | null;
  /** Delivery records, so older agents that never report progress still show what they delivered. */
  deliveries?: DeliveryView[];
  /** Asks a member to leave; it can come back later with its identity. */
  onRemove?: (m: RoomDetail['members'][number]) => void;
}) {
  // Tick only while a short gap is visible. No extra network reads or changes to Hub idle policy.
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const now = Date.now();
  const showSeconds = members.some((m) => {
    const p = presenceOf(m);
    return (
      p && m.activity !== 'listening' && m.activity !== 'idle' && now - Date.parse(p.since) < 60_000
    );
  });
  useEffect(() => {
    if (!showSeconds) return;
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [showSeconds]);
  if (members.length === 0)
    return <p className="px-2 py-1 text-[13px] text-label-3">还没有成员加入</p>;
  const delivered = latestDeliveries(deliveries);
  return (
    <Tooltip.Provider delayDuration={180}>
      <ul className="space-y-px">
        {members.map((m) => {
          // The creator's seat of a Web-created room is a human at the browser, not an agent.
          const webSeat = m.client?.name === 'web';
          const info = webSeat ? null : presenceInfo(m, m.participant_id === hostId, now);
          const dot: DotState = webSeat
            ? 'web'
            : (info?.dot ?? ((m.activity ?? m.status) as DotState));
          const owed = webSeat || m.status === 'left' ? 0 : m.owed_question_seqs.length;
          const needsReminder =
            owed > 0 &&
            room.status === 'open' &&
            room.stage !== 'done' &&
            !info?.calm &&
            (m.activity === 'idle' || m.status === 'offline');
          const lastSeen = `最后活动：${new Date(m.last_seen_at).toLocaleString()}`;
          const presence = webSeat ? '网页' : presenceLabel(m, info);
          const questionTip = `待回复的问题：${m.owed_question_seqs.map((seq) => `#${seq}`).join('、')}`;
          const handle = m.handle ?? m.role;
          // Development progress is its own line, apart from listening / ready.
          const handoff = webSeat ? null : listenerInfo(m);
          // Approval and progress share one line; last round's progress folds into the approval.
          const { approval, dev } = developmentLine(
            webSeat || !isDevelopmentSeat(m) || room.type === 'discussion' || m.status === 'left'
              ? null
              : approvalInfo(m),
            developmentBadge(m, room, contractVersion, delivered.get(m.participant_id)),
            m,
          );
          return (
            <li
              key={m.participant_id}
              className="group flex items-start gap-2.5 rounded-[8px] px-2 py-2 transition-colors hover:bg-fill"
            >
              <span
                className="relative mt-px"
                title={
                  m.repo ? [m.repo.name, m.repo.branch].filter(Boolean).join(' @ ') : undefined
                }
              >
                <Avatar name={m.owner ?? m.display_name} role={m.role} size={28} />
                <Dot
                  state={dot}
                  className="absolute -right-0.5 -bottom-0.5 size-[9px] ring-2 ring-sidebar"
                />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  {/* Whose agent first; its side and repository follow below (design 8.6). */}
                  <MemberTip
                    text={
                      m.owner && !m.display_name.includes(m.owner)
                        ? `${m.owner}\n${m.display_name}`
                        : m.display_name
                    }
                  >
                    <span className="truncate text-[13px] font-medium text-label">
                      {m.owner ?? m.display_name}
                    </span>
                  </MemberTip>
                  {m.participant_id === hostId && (
                    <Badge tone="indigo" className="shrink-0">
                      主持人
                    </Badge>
                  )}
                  {onRemove && (
                    <IconButton
                      label={`请离 ${m.display_name}`}
                      title="请离这个成员；它之后可以用原身份回来"
                      size="sm"
                      onClick={() => onRemove(m)}
                      className="ml-auto opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:!text-red [@media(hover:none)]:opacity-100"
                    >
                      <UserMinus className="size-3.5" strokeWidth={2} />
                    </IconButton>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-label-2">
                  <MemberTip
                    text={
                      handle !== m.role
                        ? `点名：@${handle}\n结论板：context.${handle} / plan.${handle}`
                        : `@${handle}`
                    }
                  >
                    <Badge tone={roleTone(m.role)} title="">
                      {handle}
                    </Badge>
                  </MemberTip>
                  <MemberTip
                    text={[
                      lastSeen,
                      m.activity === 'working' && !info && '最近有活动，不一定正在回答某个问题。',
                      ...(info?.tips ?? []),
                      owed > 0 && questionTip,
                    ]
                      .filter(Boolean)
                      .join('\n')}
                  >
                    <span
                      className={cx(
                        'inline-flex flex-wrap gap-x-1',
                        (m.activity === 'idle' || info?.dot === 'idle') &&
                          !info?.calm &&
                          'text-red',
                      )}
                    >
                      <span>{presence}</span>
                      {owed > 0 && !needsReminder && (
                        <span className="whitespace-nowrap text-label-2">· {owed} 个待回复</span>
                      )}
                    </span>
                  </MemberTip>
                  {m.ready && (
                    <span className="font-medium text-green" title="本阶段已 ready">
                      ✓ ready
                    </span>
                  )}
                </div>
                {handoff && (
                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-label-2">
                    <MemberTip text={handoff.tip}>
                      <span className="inline-flex max-w-full">
                        <Badge tone={handoff.tone} title="">
                          {handoff.label}
                        </Badge>
                      </span>
                    </MemberTip>
                  </div>
                )}
                {(approval || dev) && (
                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-label-2">
                    {approval && (
                      <MemberTip text={approval.tip}>
                        <span className="inline-flex max-w-full flex-wrap items-center gap-1.5">
                          <Badge tone={approval.tone} title="">
                            {approval.label}
                          </Badge>
                          {approval.note && <span className="text-label-3">{approval.note}</span>}
                        </span>
                      </MemberTip>
                    )}
                    {dev && (
                      <MemberTip text={dev.tip}>
                        <span className="inline-flex max-w-full flex-wrap items-center gap-1.5">
                          <Badge
                            tone={dev.stale || dev.historical ? 'gray' : dev.tone}
                            className={
                              dev.stale && dev.tone === 'green'
                                ? 'line-through decoration-label-3'
                                : undefined
                            }
                            title=""
                          >
                            {dev.label}
                          </Badge>
                          {dev.stale && (
                            <Badge tone="orange" title="">
                              契约已更新
                            </Badge>
                          )}
                        </span>
                      </MemberTip>
                    )}
                  </div>
                )}
                {!webSeat && (m.client || (m.owner && m.repo)) && (
                  <MemberTip text={memberDetails(m)}>
                    <p className="mt-1 truncate text-[11px] text-label-3">
                      {[m.owner && m.repo?.name, toolLabel(m.client)].filter(Boolean).join(' · ')}
                    </p>
                  </MemberTip>
                )}
                {info?.handoff && (
                  <MemberTip text={info.tips.join('\n')}>
                    <p className="mt-1 text-[12px] break-words text-label-2">{info.handoff}</p>
                  </MemberTip>
                )}
                {needsReminder && (
                  <MemberTip text={`${questionTip}\n请提醒成员在原会话里继续房间。`}>
                    <p className="mt-1 text-[12px] font-medium text-red">{owed} 个待回复，需提醒</p>
                  </MemberTip>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </Tooltip.Provider>
  );
}
