import type { MessageView } from '@agentcowork/shared';
import { Bell, BellOff, ChevronsLeft, ChevronsRight, PlugZap } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useRoomNotifications } from '../lib/notify';
import { contractVersion } from '../lib/development';
import { useRoomSync } from '../lib/use-room-sync';
import { Board } from '../components/Board';
import { Composer, NAME_KEY, stored } from '../components/Composer';
import { Deliveries } from '../components/Deliveries';
import { Members } from '../components/Members';
import { Overview } from '../components/Overview';
import { PendingQuestions } from '../components/PendingQuestions';
import { RoomControls } from '../components/RoomControls';
import { BackLink, Rail, SideSection, Tabs, type Tab } from '../components/RoomChrome';
import { StageBar } from '../components/StageBar';
import { Thread } from '../components/Thread';
import { Button, IconButton } from '../components/ui/button';
import { cx } from '../components/ui/cx';
import { useAlert, useConfirm } from '../components/ui/dialog';
import { Badge, Dot } from '../components/ui/misc';
import { ResizeHandle } from '../components/ui/resize-handle';
import type { Api, RoomDetail } from '../lib/api';
import { NOTICE_TEXT, sendBlocked } from '../lib/link-state';
import { mergeMessages, removeConfirmText, roomTypeName, STAGE_LABELS } from '../lib/format';
import { useMediaQuery, usePersistedFlag, usePersistedNumber } from '../lib/layout';

const PAGE = 100;

export function RoomPage({ api, slug }: { api: Api; slug: string }) {
  const {
    detail,
    messages,
    setMessages,
    hasOlder,
    setHasOlder,
    refreshDetail,
    notice,
    live,
    updating,
    lost,
  } = useRoomSync(api, slug, PAGE);
  const notify = useRoomNotifications(detail);
  const [replyTo, setReplyTo] = useState<MessageView | null>(null);
  const [tab, setTab] = useState<Tab>('thread');
  // One name for speaking and for host actions.
  const [name, setName] = useState(() => stored(NAME_KEY));
  const confirm = useConfirm();
  const alert = useAlert();
  // Three columns from 1280px, two from 1024px, one below. The side columns can be folded away
  // to give the discussion the room (remembered per browser).
  const wide = useMediaQuery('(min-width: 1280px)');
  const mid = useMediaQuery('(min-width: 1024px)') && !wide;
  const [leftOpen, setLeftOpen] = usePersistedFlag('agentcowork.layout.left', true);
  const [rightOpen, setRightOpen] = usePersistedFlag('agentcowork.layout.right', true);
  // Column widths dragged by the reader (px); null = the default proportions.
  const [leftWidth, setLeftWidth] = usePersistedNumber('agentcowork.layout.leftWidth');
  const [rightWidth, setRightWidth] = usePersistedNumber('agentcowork.layout.rightWidth');
  const grid = useRef<HTMLDivElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const changeName = (value: string) => {
    setName(value);
    try {
      localStorage.setItem(NAME_KEY, value.trim());
    } catch {
      // ignore
    }
  };

  // A message to scroll to once it is rendered (see jumpTo).
  const [jump, setJump] = useState<number | null>(null);
  /**
   * Scrolls the thread to a message, loading older pages first when it is not loaded yet, and
   * flashes it. Used by "在讨论中查看" on a pending question.
   */
  const jumpTo = async (seq: number) => {
    let first = messages[0]?.seq;
    let more = hasOlder;
    const loaded: MessageView[] = [];
    while (first !== undefined && seq < first && more) {
      const res = await api.messages(slug, { before_seq: first, limit: PAGE });
      if (res.messages.length === 0) break;
      loaded.push(...res.messages);
      first = Math.min(first, res.messages[0]!.seq);
      more = res.has_more;
    }
    if (loaded.length) {
      setMessages((cur) => mergeMessages(cur, loaded));
      setHasOlder(more);
    }
    setJump(seq);
  };
  useEffect(() => {
    if (jump === null) return;
    const el = document.getElementById(`msg-${jump}`);
    setJump(null);
    if (!el) return;
    // Smooth only for short distances: a long smooth scroll gets cut off when the thread re-renders.
    const far = Math.abs(el.getBoundingClientRect().top) > window.innerHeight * 2;
    el.scrollIntoView({ behavior: far ? 'auto' : 'smooth', block: 'center' });
    const ring = ['ring-2', 'ring-accent'];
    el.classList.add(...ring);
    setTimeout(() => el.classList.remove(...ring), 2000);
  }, [jump, messages]);

  const loadOlder = async () => {
    const first = messages[0];
    if (!first) return;
    const res = await api.messages(slug, { before_seq: first.seq, limit: PAGE });
    setMessages((cur) => mergeMessages(cur, res.messages));
    setHasOlder(res.has_more);
  };

  if (notice && !detail) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-8">
        <BackLink />
        <p role="status" className="mt-6 text-label-2">
          {notice.kind === 'error'
            ? notice.message
            : notice.kind === 'restarting'
              ? '服务更新中，正在自动重连。'
              : '暂时无法加载房间，正在自动重试。'}
        </p>
      </main>
    );
  }
  if (!detail) return <p className="p-8 text-label-3">加载中…</p>;

  const synced = live && !notice;
  const blocked = sendBlocked(notice, lost);
  const { room } = detail;
  const stageLabel = STAGE_LABELS[room.stage] ?? room.stage;
  // Which columns show: wide = sidebar | thread | board; mid = thread | sidebar or board; narrow
  // = the one picked in the tabs.
  const showSidebar = wide ? leftOpen : mid ? rightOpen && tab === 'room' : tab === 'room';
  const showBoard = wide ? rightOpen : mid ? rightOpen && tab !== 'room' : tab === 'board';
  const showThread = wide || mid || tab === 'thread';
  // A folded side column stays as a thin rail at its edge, labelled, that unfolds it on click.
  // Between the columns sit zero-width tracks holding the drag handles.
  const RAIL = '2.5rem';
  const RAIL_PX = 40;
  const LEFT_DEFAULT = 264;
  const MIN_THREAD = 360;
  const leftHandle = wide && leftOpen;
  const rightHandle = (wide || mid) && rightOpen;
  const columns = [
    // Capped by share of the page, so a width dragged on a big window never crushes the thread.
    wide && (leftOpen ? `min(${leftWidth ?? LEFT_DEFAULT}px, 30%)` : RAIL),
    leftHandle && '0px',
    rightHandle && rightWidth !== null ? 'minmax(0,1fr)' : 'minmax(0,3fr)',
    rightHandle && '0px',
    (wide || mid) &&
      (rightOpen ? (rightWidth !== null ? `min(${rightWidth}px, 60%)` : 'minmax(0,2fr)') : RAIL),
  ].filter(Boolean);
  const gridWidth = () => grid.current?.clientWidth ?? window.innerWidth;
  const leftNow = () => (wide ? (leftOpen ? (leftWidth ?? LEFT_DEFAULT) : RAIL_PX) : 0);
  const rightNow = () =>
    (mid && tab === 'room' ? asideRef.current : boardRef.current)?.offsetWidth ?? 0;
  const rightLabel = wide || tab !== 'room' ? '结论板' : '阶段与成员';
  /** Folds the column the sidebar is in: the left one when wide, the right one in between. */
  const foldSidebar = wide ? () => setLeftOpen(false) : mid ? () => setRightOpen(false) : undefined;
  const removeMember = async (m: RoomDetail['members'][number]) => {
    const isHost = m.participant_id === room.host?.participant_id;
    const ok = await confirm({
      title: `请 ${m.display_name} 离开房间？`,
      message: removeConfirmText(m, isHost),
      confirmLabel: '请离',
      destructive: true,
    });
    if (!ok) return;
    void api
      .removeMember(slug, m.participant_id, name.trim() || 'Human')
      .then(refreshDetail, (e: Error) => void alert('没能请离这个成员', e.message));
  };
  return (
    <div className="relative flex h-dvh flex-col overflow-hidden">
      <header className="z-10 flex h-12 shrink-0 items-center gap-2 border-b border-separator bg-chrome px-2 backdrop-blur-xl backdrop-saturate-150 sm:px-3">
        <BackLink />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h1 className="min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em]">
            {room.title}
          </h1>
          <span className="hidden shrink-0 font-mono text-[12px] text-label-3 sm:inline">
            {room.slug}
          </span>
          <Badge
            tone={room.type === 'bug' ? 'red' : room.type === 'discussion' ? 'teal' : 'gray'}
            className="max-md:hidden"
          >
            {roomTypeName(room.type)}
          </Badge>
          {/* The stage stepper is in the sidebar; when that is not shown, the badge says it. */}
          {!(wide && leftOpen) && <Badge tone="blue">{stageLabel}</Badge>}
          {room.status === 'closed' && <Badge tone="gray">已关闭</Badge>}
        </div>
        <span
          className={cx(
            'hidden items-center gap-1.5 text-[12px] sm:flex',
            synced ? 'text-label-2' : 'text-label-3',
          )}
          title={
            updating
              ? 'Hub 正在更新，稍后自动重连'
              : notice
                ? NOTICE_TEXT[notice.kind]
                : live
                  ? '实时同步中'
                  : '正在连接'
          }
        >
          <Dot state={synced ? 'live' : 'off'} className="size-[7px]" />
          {updating ? 'Hub 正在更新' : notice ? '同步重试中' : live ? '实时' : '连接中'}
        </span>
        {notify.state !== 'unsupported' && (
          <IconButton
            label={
              notify.state === 'on'
                ? '已开启通知：有问题等人回答、房间暂停、阶段变化时提醒（点击关闭）'
                : notify.state === 'denied'
                  ? '浏览器已拒绝通知，请在浏览器的网站设置里允许'
                  : '开启通知：页面在后台时，有问题等人回答、房间暂停、阶段变化会弹系统通知'
            }
            size="sm"
            onClick={() => void notify.toggle()}
            disabled={notify.state === 'denied'}
          >
            {notify.state === 'on' ? (
              <Bell className="size-4 text-accent" strokeWidth={2.2} />
            ) : (
              <BellOff className="size-4" strokeWidth={2.2} />
            )}
          </IconButton>
        )}
        <a href={`#/connect/${encodeURIComponent(room.slug)}`} className="shrink-0">
          <Button variant="tinted" size="sm" tabIndex={-1}>
            <PlugZap className="size-3.5" strokeWidth={2.2} />
            <span className="hidden sm:inline">接入 Agent</span>
          </Button>
        </a>
      </header>
      {notice && (
        <p
          role="status"
          className="shrink-0 border-b border-separator bg-orange/10 px-4 py-2 text-[13px] leading-snug text-orange"
        >
          {notice.kind === 'error'
            ? `${NOTICE_TEXT.error}：${notice.message}`
            : NOTICE_TEXT[notice.kind]}
          {blocked && ' 恢复前暂不能发送。'}
        </p>
      )}
      {room.status === 'paused' && (
        <p className="shrink-0 border-b border-separator bg-orange/10 px-4 py-2 text-[13px] text-orange">
          房间已暂停：{detail.pause_reason ?? '等待人来处理'}。在讨论区发言即可恢复。
        </p>
      )}
      {!wide && (!mid || rightOpen) && (
        <Tabs mid={mid} tab={tab} onChange={setTab} memberCount={detail.members.length} />
      )}
      <div
        ref={grid}
        className="grid min-h-0 flex-1"
        style={{ gridTemplateColumns: columns.join(' '), gridTemplateRows: 'minmax(0,1fr)' }}
      >
        {leftHandle && (
          <div style={{ order: 1 }} className="min-h-0">
            <ResizeHandle
              label="调整左栏宽度"
              edge="left"
              width={leftNow}
              min={208}
              max={() => Math.min(448, gridWidth() - rightNow() - MIN_THREAD)}
              onResize={(w, commit) => setLeftWidth(w, commit)}
              onReset={() => setLeftWidth(null)}
            />
          </div>
        )}
        {rightHandle && (
          <div style={{ order: 3 }} className="min-h-0">
            <ResizeHandle
              label={wide || tab !== 'room' ? '调整结论板宽度' : '调整右栏宽度'}
              edge="right"
              width={rightNow}
              min={280}
              max={() => gridWidth() - leftNow() - MIN_THREAD}
              onResize={(w, commit) => setRightWidth(w, commit)}
              onReset={() => setRightWidth(null)}
            />
          </div>
        )}
        <aside
          ref={asideRef}
          style={{ order: wide ? 0 : 4 }}
          className={cx(
            showSidebar ? 'flex' : 'hidden',
            'relative min-h-0 flex-col gap-6 overflow-y-auto bg-sidebar px-3 py-4',
            wide ? 'border-r border-separator' : mid && 'border-l border-separator',
          )}
        >
          <SideSection
            title="阶段"
            action={
              foldSidebar && (
                <IconButton label={wide ? '收起左栏' : '收起右栏'} size="sm" onClick={foldSidebar}>
                  {wide ? (
                    <ChevronsLeft className="size-3.5" strokeWidth={2.2} />
                  ) : (
                    <ChevronsRight className="size-3.5" strokeWidth={2.2} />
                  )}
                </IconButton>
              )
            }
          >
            <StageBar stages={detail.stages} current={room.stage} />
          </SideSection>
          <SideSection title="概览">
            <Overview detail={detail} />
          </SideSection>
          <SideSection title={`成员 · ${detail.members.length}`}>
            <Members
              room={room}
              members={detail.members}
              hostId={room.host?.participant_id}
              contractVersion={contractVersion(detail.board)}
              deliveries={detail.deliveries}
              onRemove={(m) => void removeMember(m)}
            />
          </SideSection>
          {detail.deliveries.length > 0 && (
            <SideSection title="交付">
              <Deliveries deliveries={detail.deliveries} />
            </SideSection>
          )}
          {room.status !== 'archived' && (
            <SideSection title="主持操作">
              <RoomControls
                api={api}
                name={name}
                slug={slug}
                stages={detail.stages}
                currentStage={room.stage}
                status={room.status}
                members={detail.members}
                hostId={room.host?.participant_id}
                onChanged={() => void refreshDetail()}
              />
            </SideSection>
          )}
        </aside>
        <div
          style={{ order: 2 }}
          className={cx(showThread ? 'flex' : 'hidden', 'min-h-0 min-w-0 flex-col')}
        >
          <Thread
            messages={messages}
            members={detail.members}
            hasOlder={hasOlder}
            onLoadOlder={() => void loadOlder()}
            onReply={setReplyTo}
            banner={
              detail.pending_questions.length > 0 && (
                <div className="shrink-0 border-b border-separator px-3 py-2.5 [&>*]:mx-auto [&>*]:max-w-[56rem]">
                  <PendingQuestions
                    questions={detail.pending_questions}
                    members={detail.members}
                    onReply={setReplyTo}
                    onShowInThread={jumpTo}
                  />
                </div>
              )
            }
          />
          <Composer
            api={api}
            name={name}
            onNameChange={changeName}
            slug={slug}
            disabled={room.status === 'closed'}
            blocked={blocked}
            replyTo={replyTo}
            replyTargets={
              replyTo
                ? detail.pending_questions.find((q) => q.seq === replyTo.seq)?.waiting_on_humans
                : undefined
            }
            onClearReply={() => setReplyTo(null)}
          />
        </div>
        <div
          ref={boardRef}
          style={{ order: 4 }}
          className={cx(
            showBoard ? 'flex' : 'hidden',
            'min-h-0 min-w-0 flex-col',
            (wide || mid) && 'border-l border-separator',
          )}
        >
          <Board
            api={api}
            slug={slug}
            room={room}
            sections={detail.board}
            members={detail.members}
            pending={detail.pending_questions}
            deliveries={detail.deliveries}
            onChanged={() => void refreshDetail()}
            onCollapse={wide || mid ? () => setRightOpen(false) : undefined}
          />
        </div>
        {wide && !leftOpen && (
          <Rail side="left" label="阶段 · 成员 · 主持" onExpand={() => setLeftOpen(true)} />
        )}
        {(wide || mid) && !rightOpen && (
          <Rail side="right" label={rightLabel} onExpand={() => setRightOpen(true)} />
        )}
      </div>
    </div>
  );
}
