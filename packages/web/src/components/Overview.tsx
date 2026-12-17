import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { fetchHubVersion, type RoomDetail } from '../lib/api';
import { copyText } from '../lib/development';
import { firstLine } from '@agentcowork/shared';
import { inviteText, summaryText } from '../lib/share';
import { useAlert } from './ui/dialog';
import { Button } from './ui/button';

/**
 * Room overview for someone arriving mid-way (design 12): the one-line conclusion, or the first
 * line of the requirement, and texts to paste into the team chat.
 */
export function Overview({ detail }: { detail: RoomDetail }) {
  const { room, board } = detail;
  // Invite links must work for teammates: prefer the hub's public address over the one this
  // browser happens to use (e.g. 127.0.0.1 on the host's own machine).
  const [origin, setOrigin] = useState(window.location.origin);
  useEffect(() => {
    let live = true;
    void fetchHubVersion().then((v) => {
      if (live && v?.public_url) setOrigin(v.public_url);
    });
    return () => {
      live = false;
    };
  }, []);
  const local = /^https?:\/\/(localhost|127\.|\[::1\])/.test(origin);
  const source = board.requirement ?? board.topic ?? board['bug.symptom'];
  const summary = board.summary?.content.trim();
  const headline = room.summary
    ? { label: '结论', text: room.summary }
    : source
      ? { label: room.type === 'bug' ? '现象' : '需求', text: firstLine(source.content) }
      : null;
  return (
    <div className="space-y-2.5">
      {headline && (
        <p className="text-[13px] leading-snug text-label-2">
          <span className="mr-1.5 font-medium text-label">{headline.label}</span>
          {headline.text}
        </p>
      )}
      {local && (
        <p className="text-[12px] leading-snug text-orange">
          你正在用本机地址打开页面，邀请里的链接同事打不开。请改用局域网地址打开，或设置
          AGENTCOWORK_PUBLIC_URL。
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <CopyButton label="复制邀请" text={() => inviteText(origin, room)} />
        {summary && <CopyButton label="复制总结" text={() => summaryText(origin, room, summary)} />}
      </div>
    </div>
  );
}

function CopyButton({ label, text }: { label: string; text: () => string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const alert = useAlert();
  const copy = async () => {
    const value = text();
    if (await copyText(value)) {
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } else {
      // The browser refused: show the text so it can be selected by hand.
      void alert('浏览器不允许复制，请手动选中复制', value);
    }
  };
  return (
    <Button
      variant="secondary"
      size="sm"
      onClick={() => void copy()}
      title="生成可以直接贴进团队群聊（如 Slack、Lark）的文字"
    >
      {copied ? (
        <Check className="size-3.5" strokeWidth={2.2} />
      ) : (
        <Copy className="size-3.5" strokeWidth={2.2} />
      )}
      {copied ? '已复制' : label}
    </Button>
  );
}
