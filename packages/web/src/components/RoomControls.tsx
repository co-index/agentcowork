import type { AbsentMemberView } from '@agentcowork/shared';
import { Pause, Play, RotateCcw, XCircle } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { ApiError, type Api, type RoomDetail } from '../lib/api';
import {
  absentConfirmText,
  missingTestPlanText,
  skippedStages,
  skipStagesText,
  STAGE_LABELS,
} from '../lib/format';
import { Button } from './ui/button';
import { useConfirm } from './ui/dialog';
import { Card, Note } from './ui/misc';
import { Select } from './ui/select';

/** The user declined a confirmation; not an error to report. */
class Cancelled extends Error {}

/** Host actions in the room sidebar; acts under the name typed in the composer. */
export function RoomControls({
  api,
  name,
  slug,
  stages,
  currentStage,
  status,
  members,
  hostId,
  onChanged,
}: {
  api: Api;
  /** The human's name from the composer; empty means "Human". */
  name: string;
  slug: string;
  stages: string[];
  currentStage: string;
  status: string;
  members: RoomDetail['members'];
  hostId?: string;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);
  const confirm = useConfirm();

  const run = async (action: () => Promise<unknown>, success: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await action();
      setNotice({ text: success, ok: true });
      onChanged();
    } catch (err) {
      if (err instanceof Cancelled) setNotice({ text: '已取消', ok: false });
      else setNotice({ text: err instanceof ApiError ? err.message : '操作失败', ok: false });
    } finally {
      setBusy(false);
    }
  };

  /**
   * Moving forward past offline members (design 9.2) or without a test document (design 8.3)
   * needs an explicit confirmation; each one confirmed is passed on the retry.
   */
  const setStage = async (stage: string) => {
    const who = name.trim() || 'Human';
    const skipped = skippedStages(stages, currentStage, stage);
    if (skipped.length > 0) {
      const ok = await confirm({
        title: '一次跳过多个阶段？',
        message: skipStagesText(skipped, stage),
        confirmLabel: '仍然跳过',
      });
      if (!ok) throw new Cancelled();
    }
    const opts: { allowAbsent?: boolean; allowIncomplete?: boolean } = {};
    for (;;) {
      try {
        await api.setStage(slug, stage, who, opts);
        return;
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        if (err.code === 'MEMBERS_OFFLINE' && !opts.allowAbsent) {
          const offline = (err.data.offline ?? []) as AbsentMemberView[];
          const ok = await confirm({
            title: '有成员离线',
            message: absentConfirmText(stage, offline),
            confirmLabel: '仍然推进',
          });
          if (!ok) throw new Cancelled();
          opts.allowAbsent = true;
        } else if (err.code === 'BOARD_INCOMPLETE' && !opts.allowIncomplete) {
          const ok = await confirm({
            title: '还没有测试文档',
            message: missingTestPlanText(stage),
            confirmLabel: '仍然推进',
          });
          if (!ok) throw new Cancelled();
          opts.allowIncomplete = true;
        } else {
          throw err;
        }
      }
    }
  };

  const who = name.trim() || 'Human';
  const noticeNote = notice && (
    <div className="px-1">
      <Note tone={notice.ok ? 'green' : 'orange'}>{notice.text}</Note>
    </div>
  );
  if (status === 'archived') return null;
  if (status === 'closed') {
    return (
      <div className="space-y-2">
        <Button
          variant="tinted"
          size="sm"
          className="w-full"
          disabled={busy}
          onClick={async () => {
            const ok = await confirm({
              title: '重新打开这个房间？',
              message: REOPEN_TEXT,
              confirmLabel: '重新打开',
            });
            if (ok) void run(() => api.reopenRoom(slug, who), '房间已重新打开，当前为暂停状态');
          }}
        >
          <RotateCcw className="size-3.5" strokeWidth={2.4} />
          重新打开
        </Button>
        {noticeNote}
      </div>
    );
  }
  const hostValue = hostId && members.some((m) => m.participant_id === hostId) ? hostId : '';
  return (
    <div className="space-y-2">
      <Card className="divide-y divide-separator">
        <Row label="阶段">
          <Select
            aria-label="房间阶段"
            value={currentStage}
            disabled={busy}
            onChange={(stage) => void run(() => setStage(stage), '阶段已更新')}
            options={stages.map((stage) => ({ value: stage, label: STAGE_LABELS[stage] ?? stage }))}
            className="w-full"
          />
        </Row>
        <Row label="主持人">
          <Select
            aria-label="主持人"
            value={hostValue}
            disabled={busy}
            placeholder="（没有主持人）"
            onChange={async (id) => {
              const target = members.find((m) => m.participant_id === id);
              if (!target) return;
              const ok = await confirm({
                title: `把主持人交给 ${target.display_name}？`,
                message: '它会负责推进阶段、记录决定和关闭问题。',
                confirmLabel: '转交',
              });
              if (!ok) return;
              void run(
                () => api.setHost(slug, target.participant_id, who),
                `主持人已交给 ${target.display_name}`,
              );
            }}
            options={[
              { value: '', label: '（没有主持人）', disabled: true },
              ...members.map((m) => ({
                value: m.participant_id,
                label: m.display_name,
                hint:
                  m.status === 'offline' ? '离线' : m.activity === 'idle' ? '未在监听' : undefined,
              })),
            ]}
            className="w-full"
          />
        </Row>
      </Card>
      <div className="flex gap-2">
        {status === 'paused' ? (
          <Button
            variant="tinted"
            size="sm"
            className="flex-1"
            disabled={busy}
            onClick={() => void run(() => api.resumeRoom(slug, who), '房间已恢复')}
          >
            <Play className="size-3.5" strokeWidth={2.4} />
            恢复房间
          </Button>
        ) : (
          <Button
            variant="warning"
            size="sm"
            className="flex-1"
            disabled={busy}
            onClick={() => void run(() => api.pauseRoom(slug, who), '房间已暂停')}
          >
            <Pause className="size-3.5" strokeWidth={2.4} />
            暂停房间
          </Button>
        )}
        <Button
          variant="destructive"
          size="sm"
          className="flex-1"
          disabled={busy}
          onClick={async () => {
            const ok = await confirm({
              title: '关闭这个房间？',
              message: '关闭后 agent 不能继续发言。之后可以重新打开，房间会恢复为暂停。',
              confirmLabel: '关闭房间',
              destructive: true,
            });
            if (ok) void run(() => api.closeRoom(slug, who), '房间已关闭');
          }}
        >
          <XCircle className="size-3.5" strokeWidth={2.4} />
          关闭房间
        </Button>
      </div>
      {noticeNote}
    </div>
  );
}

/** What reopening does (design 8.5); exported for the guide test. */
export const REOPEN_TEXT =
  '房间会恢复为「暂停」，讨论记录、结论板、成员和主持人都保留。成员关闭时已离开，' +
  '需要各自回原会话说「继续房间」用原身份接回；人回来后再点「恢复房间」。' +
  '关闭前的开发确认不会恢复，开工前要重新确认。';

/** One labeled row of the grouped host form. */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex items-center gap-3 px-3 py-2">
      <span className="w-12 shrink-0 text-[13px] text-label-2">{label}</span>
      <span className="min-w-0 flex-1">{children}</span>
    </label>
  );
}
