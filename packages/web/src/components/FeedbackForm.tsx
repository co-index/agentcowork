import type { FeedbackCategory } from '@agentcowork/shared';
import { useState } from 'react';
import { Button } from './ui/button';
import { fieldClass } from './ui/field';
import { Card, Note } from './ui/misc';
import { Select } from './ui/select';
import { NAME_KEY, stored } from './Composer';
import type { Api } from '../lib/api';

const CATEGORIES: { value: FeedbackCategory; label: string }[] = [
  { value: 'bug', label: 'Bug：坏了、报错' },
  { value: 'ux', label: '体验：难用、看不懂' },
  { value: 'docs', label: '文档：说明不清或不对' },
  { value: 'feature', label: '功能需求：想要什么' },
];

/** A person reports a problem with AgentCowork itself from the Web (design 7.3). */
export function FeedbackForm({
  api,
  onSubmitted,
  onCancel,
}: {
  api: Api;
  onSubmitted: () => void;
  onCancel: () => void;
}) {
  const [category, setCategory] = useState<FeedbackCategory>('bug');
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [room, setRoom] = useState('');
  const [name, setName] = useState(() => stored(NAME_KEY));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!title.trim() || !detail.trim()) {
      setError('标题和详情都要填');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.submitFeedback({
        category,
        title: title.trim(),
        detail: detail.trim(),
        ...(room.trim() ? { room: room.trim() } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      try {
        if (name.trim()) localStorage.setItem(NAME_KEY, name.trim());
      } catch {
        // remembering the name is a convenience only
      }
      onSubmitted();
    } catch (e) {
      setError(`提交失败：${e instanceof Error ? e.message : '未知错误'}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="mb-4 space-y-3 p-4">
      <div className="grid gap-3 sm:grid-cols-[auto_1fr]">
        <label className="block space-y-1.5">
          <span className="block text-[13px] font-semibold">类别</span>
          <Select
            aria-label="反馈类别"
            className="w-full sm:w-52"
            value={category}
            onChange={(v) => setCategory(v as FeedbackCategory)}
            options={CATEGORIES}
          />
        </label>
        <label className="block space-y-1.5">
          <span className="block text-[13px] font-semibold">标题</span>
          <input
            className={`${fieldClass} block h-8`}
            value={title}
            maxLength={200}
            placeholder="一句话说清是什么问题"
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
      </div>
      <label className="block space-y-1.5">
        <span className="block text-[13px] font-semibold">详情</span>
        <textarea
          className={`${fieldClass} min-h-28`}
          value={detail}
          maxLength={8000}
          placeholder={'做了什么、期望什么、实际发生了什么；大概的时间。\n不要贴代码、令牌和密码。'}
          onChange={(e) => setDetail(e.target.value)}
        />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1.5">
          <span className="block text-[13px] font-semibold">房间号（可选）</span>
          <input
            className={`${fieldClass} block h-8 font-mono`}
            value={room}
            maxLength={100}
            placeholder="例如 REQ-XXXXXX"
            onChange={(e) => setRoom(e.target.value)}
          />
        </label>
        <label className="block space-y-1.5">
          <span className="block text-[13px] font-semibold">你的名字</span>
          <input
            className={`${fieldClass} block h-8`}
            value={name}
            maxLength={60}
            placeholder="方便我们找你确认细节"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      </div>
      {error && <Note tone="red">{error}</Note>}
      <div className="flex justify-end gap-2">
        <Button variant="plain" onClick={onCancel} disabled={busy}>
          取消
        </Button>
        <Button variant="primary" onClick={() => void submit()} disabled={busy}>
          {busy ? '提交中…' : '提交'}
        </Button>
      </div>
    </Card>
  );
}
