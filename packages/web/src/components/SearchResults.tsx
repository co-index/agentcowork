import type { SearchHit } from '@agentcowork/shared';
import { Badge, Card } from './ui/misc';
import { boardLabel, relativeTime, ROOM_TYPE_LABELS, STAGE_LABELS } from '../lib/format';
import { splitHighlight } from '../lib/highlight';

/** Cross-room search hits (design 8.9); a click opens the room. */
export function SearchResults({ hits, query }: { hits: SearchHit[]; query: string }) {
  if (hits.length === 0) {
    return (
      <Card className="p-8 text-center text-sm text-label-2">没有找到包含“{query}”的内容。</Card>
    );
  }
  return (
    <Card className="overflow-hidden">
      <ul className="divide-y divide-separator">
        {hits.map((h, i) => (
          <li key={`${h.room.slug}|${h.source}|${h.key ?? h.seq}|${i}`}>
            <a
              href={`#/rooms/${encodeURIComponent(h.room.slug)}`}
              className="block px-4 py-3 transition-colors hover:bg-fill"
            >
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px]">
                <span className="min-w-0 truncate text-sm font-medium text-label">
                  {h.room.title}
                </span>
                <span className="font-mono text-label-3">{h.room.slug}</span>
                <Badge tone={h.source === 'board' ? 'indigo' : 'teal'}>
                  {h.source === 'board' ? `结论板 · ${boardLabel(h.key ?? '')}` : `发言 #${h.seq}`}
                </Badge>
                <Badge>{ROOM_TYPE_LABELS[h.room.type]?.short ?? h.room.type}</Badge>
                <Badge>{STAGE_LABELS[h.room.stage] ?? h.room.stage}</Badge>
                <span className="ml-auto text-label-3">{relativeTime(h.updated_at)}</span>
              </div>
              <p className="mt-1.5 text-[13px] leading-relaxed break-words text-label-2">
                {splitHighlight(h.excerpt, query).map((part, i) =>
                  part.match ? (
                    <mark key={i} className="rounded-[3px] bg-accent/20 px-0.5 text-label">
                      {part.text}
                    </mark>
                  ) : (
                    <span key={i}>{part.text}</span>
                  ),
                )}
              </p>
            </a>
          </li>
        ))}
      </ul>
    </Card>
  );
}
