import type { DeliveryView } from '@agentcowork/shared';
import { ChevronRight, ExternalLink } from 'lucide-react';
import { useState } from 'react';
import {
  DELIVERY_STATUS_LABELS,
  deliveryBadges,
  groupDeliveries,
  safeUrl,
  shortCommit,
} from '../lib/deliveries';
import { relativeTime } from '../lib/format';
import { cx } from './ui/cx';
import { Badge, Card, roleTone } from './ui/misc';

/**
 * What each member delivered (design 8.8): the latest record per member with its stand against
 * the contract; a click shows the differences, the note and the member's earlier records.
 */
export function Deliveries({ deliveries }: { deliveries: DeliveryView[] }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <Card className="divide-y divide-separator overflow-hidden">
      {groupDeliveries(deliveries).map(({ participantId, latest, earlier }) => {
        const expanded = open.has(participantId);
        const pr = safeUrl(latest.pr_url);
        const hasMore = !!(latest.differences || latest.note || earlier.length);
        return (
          <div key={participantId}>
            <button
              type="button"
              aria-expanded={expanded}
              disabled={!hasMore}
              onClick={() => toggle(participantId)}
              className={cx(
                'flex w-full items-start gap-1.5 px-2.5 py-2 text-left',
                hasMore && 'transition-colors hover:bg-fill',
              )}
            >
              <ChevronRight
                aria-hidden
                strokeWidth={2.4}
                className={cx(
                  'mt-0.5 size-3 shrink-0 text-label-3 transition-transform',
                  expanded && 'rotate-90',
                  !hasMore && 'invisible',
                )}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-1.5">
                  <Badge tone={roleTone(latest.role)}>{latest.handle}</Badge>
                  <span className="text-[12px] font-medium text-label">
                    {DELIVERY_STATUS_LABELS[latest.status]}
                  </span>
                  <span className="ml-auto shrink-0 text-[11px] text-label-3">
                    {relativeTime(latest.created_at)}
                  </span>
                </div>
                <p
                  className="flex min-w-0 font-mono text-[12px] text-label-2"
                  title={`${latest.branch} @ ${latest.commit}`}
                >
                  {/* A long branch is cut, the commit always stays visible. */}
                  <span className="min-w-0 truncate">{latest.branch}</span>
                  <span className="shrink-0 whitespace-pre"> @ {shortCommit(latest.commit)}</span>
                </p>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-label-2">
                  {latest.deploy_env && <span title="部署环境">{latest.deploy_env}</span>}
                  {latest.contract_version !== null && (
                    <span className="tabular-nums">契约 v{latest.contract_version}</span>
                  )}
                  {deliveryBadges(latest).map((b) => (
                    <Badge key={b.label} tone={b.tone}>
                      {b.label}
                    </Badge>
                  ))}
                </div>
              </div>
            </button>
            {pr && (
              <a
                href={pr}
                target="_blank"
                rel="noopener noreferrer"
                className="mb-2 ml-[1.625rem] inline-flex max-w-[calc(100%-2.25rem)] items-center gap-1 text-[12px] text-accent hover:underline"
              >
                <ExternalLink aria-hidden className="size-3 shrink-0" strokeWidth={2.2} />
                <span className="truncate">PR</span>
              </a>
            )}
            {expanded && (
              <div className="space-y-2 border-t border-separator bg-fill/50 px-2.5 py-2 pl-[1.625rem] text-[12px]">
                {latest.differences && (
                  <Detail title="与契约的差异" tone="text-red" text={latest.differences} />
                )}
                {latest.note && <Detail title="备注" text={latest.note} />}
                {earlier.length > 0 && (
                  <div>
                    <p className="mb-1 font-medium text-label-2">更早的记录</p>
                    <ul className="space-y-1.5">
                      {earlier.map((d) => (
                        <EarlierRecord key={d.id} d={d} />
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </Card>
  );
}

function Detail({ title, text, tone }: { title: string; text: string; tone?: string }) {
  return (
    <div>
      <p className={cx('mb-0.5 font-medium', tone ?? 'text-label-2')}>{title}</p>
      <p className="break-words whitespace-pre-wrap text-label-2">{text}</p>
    </div>
  );
}

function EarlierRecord({ d }: { d: DeliveryView }) {
  const pr = safeUrl(d.pr_url);
  return (
    <li className="text-label-2">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span className="font-medium text-label">{DELIVERY_STATUS_LABELS[d.status]}</span>
        <span className="font-mono">
          {d.branch} @ {shortCommit(d.commit)}
        </span>
        {d.contract_version !== null && <span>契约 v{d.contract_version}</span>}
        {deliveryBadges(d).map((b) => (
          <Badge key={b.label} tone={b.tone}>
            {b.label}
          </Badge>
        ))}
        <span className="text-label-3">{relativeTime(d.created_at)}</span>
        {pr && (
          <a
            href={pr}
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent hover:underline"
          >
            PR
          </a>
        )}
      </div>
      {d.differences && <p className="mt-0.5 break-words whitespace-pre-wrap">{d.differences}</p>}
      {d.note && <p className="mt-0.5 break-words whitespace-pre-wrap">{d.note}</p>}
    </li>
  );
}
