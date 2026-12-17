import { useEffect, useRef, useState } from 'react';
import type { RoomDetail } from './api';
import { STAGE_LABELS } from './format';

/**
 * Browser notifications for a room (design 12.5): without a chat bot, an open room page (a
 * background tab is enough) tells people when the room needs them.
 */
export interface RoomAlert {
  /** Same tag replaces an older notification instead of stacking. */
  tag: string;
  title: string;
  body: string;
}

const clip = (text: string, max = 120) =>
  text.replace(/\s+/g, ' ').trim().slice(0, max) + (text.length > max ? '…' : '');

/** What changed between two snapshots of a room that a person should hear about. */
export function roomAlerts(prev: RoomDetail | null, next: RoomDetail): RoomAlert[] {
  if (!prev) return []; // the first load is not news
  const room = next.room;
  const where = `${room.title}（${room.slug}）`;
  const alerts: RoomAlert[] = [];
  const known = new Set(prev.pending_questions.map((q) => q.seq));
  for (const q of next.pending_questions) {
    if (known.has(q.seq) || q.waiting_on_humans.length === 0) continue;
    alerts.push({
      tag: `${room.slug}:q${q.seq}`,
      title: `有问题在等人回答 · ${room.slug}`,
      body: `${q.sender}：${clip(q.content)}`,
    });
  }
  if (prev.room.status !== 'paused' && room.status === 'paused') {
    alerts.push({
      tag: `${room.slug}:paused`,
      title: `房间已暂停 · ${room.slug}`,
      body: `${where}：${next.pause_reason ?? '等待人来处理'}`,
    });
  }
  if (prev.room.stage !== room.stage) {
    const done = room.stage === 'done';
    alerts.push({
      tag: `${room.slug}:stage`,
      title: done
        ? `房间已完成 · ${room.slug}`
        : `进入「${STAGE_LABELS[room.stage] ?? room.stage}」 · ${room.slug}`,
      body: where,
    });
  }
  return alerts;
}

/** How long a member may be out of its loop before the room page warns (design 12.5). */
export const STALL_MINUTES = 10;

/**
 * Members whose agent stopped listening while the room still needs them: before the plan is final
 * (a room without a finalize stage: until done), an agent seat that is idle or offline for
 * STALL_MINUTES. Human seats at the browser and members that left are not counted.
 */
export function stalledMembers(detail: RoomDetail, now = Date.now()): RoomDetail['members'] {
  const { room, stages } = detail;
  if (room.status !== 'open') return [];
  const at = stages.indexOf(room.stage);
  const cut = stages.indexOf('finalize');
  if (cut >= 0 ? at > cut : room.stage === 'done') return [];
  return detail.members.filter((m) => {
    if (m.status === 'left' || m.client?.name === 'web') return false;
    if (m.status !== 'offline' && m.presence?.state === 'waiting_for_user') return false;
    if (m.status !== 'offline' && m.activity !== 'idle') return false;
    const seen = Date.parse(m.last_seen_at);
    return Number.isFinite(seen) && now - seen >= STALL_MINUTES * 60_000;
  });
}

/**
 * One alert per stalled member per stall: the tag carries its last_seen_at, so a member that comes
 * back and stalls again is announced again. Tags in `sent` are skipped and the new ones added.
 */
export function stallAlerts(detail: RoomDetail, sent: Set<string>, now = Date.now()): RoomAlert[] {
  const slug = detail.room.slug;
  const alerts: RoomAlert[] = [];
  for (const m of stalledMembers(detail, now)) {
    const tag = `${slug}:stall:${m.participant_id}:${m.last_seen_at}`;
    if (sent.has(tag)) continue;
    sent.add(tag);
    alerts.push({
      tag,
      title: `成员停止监听 · ${slug}`,
      body: `${m.owner ?? m.display_name}（${m.role}）的 agent 已 ${STALL_MINUTES} 分钟以上没在听，请让它回到房间：在它的 agent 会话里说「继续房间 ${slug}」`,
    });
  }
  return alerts;
}

const KEY = 'agentcowork.notify';
export type NotifyState = 'unsupported' | 'denied' | 'off' | 'on';

function readEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

function currentState(enabled: boolean): NotifyState {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return enabled && Notification.permission === 'granted' ? 'on' : 'off';
}

/**
 * Notifications for the room on this page: shows alerts while the page is hidden (a visible page
 * already shows the change). Returns the state and a toggle that asks for permission once.
 */
export function useRoomNotifications(detail: RoomDetail | null) {
  const [enabled, setEnabled] = useState(readEnabled);
  const [state, setState] = useState<NotifyState>(() => currentState(readEnabled()));
  const prev = useRef<RoomDetail | null>(null);
  const stallSent = useRef<Set<string> | null>(null);
  // A member stalls with time, not with a new snapshot: look again every minute.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), 60_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!detail) return;
    const alerts = roomAlerts(prev.current, detail);
    prev.current = detail;
    if (stallSent.current) {
      alerts.push(...stallAlerts(detail, stallSent.current));
    } else {
      // The first look is not news: remember members already stalled, announce only new stalls.
      stallSent.current = new Set();
      stallAlerts(detail, stallSent.current);
    }
    if (currentState(enabled) !== 'on' || !document.hidden) return;
    for (const a of alerts) {
      try {
        const n = new Notification(a.title, { body: a.body, tag: a.tag });
        n.onclick = () => {
          window.focus();
          n.close();
        };
      } catch {
        // Some browsers only allow notifications from a service worker; nothing to do then.
      }
    }
  }, [detail, enabled, tick]);

  const toggle = async () => {
    if (typeof Notification === 'undefined') return;
    let on = !enabled;
    if (on && Notification.permission !== 'granted') {
      on = (await Notification.requestPermission()) === 'granted';
    }
    try {
      localStorage.setItem(KEY, on ? '1' : '0');
    } catch {
      // per-browser convenience only
    }
    setEnabled(on);
    setState(currentState(on));
  };

  return { state, toggle };
}
