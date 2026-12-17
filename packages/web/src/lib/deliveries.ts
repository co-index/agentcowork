import type { DeliveryView } from '@agentcowork/shared';
import type { Tone } from '../components/ui/misc';

export const DELIVERY_STATUS_LABELS: Record<DeliveryView['status'], string> = {
  implemented: '已实现',
  deployed: '已部署',
};

/** Records of one member, newest first, in the order members first appear (newest delivery first). */
export interface MemberDeliveries {
  participantId: string;
  latest: DeliveryView;
  earlier: DeliveryView[];
}

/** Groups newest-first records by member: each member's latest is its current state. */
export function groupDeliveries(deliveries: DeliveryView[]): MemberDeliveries[] {
  const groups = new Map<string, MemberDeliveries>();
  for (const d of deliveries) {
    const group = groups.get(d.participant_id);
    if (group) group.earlier.push(d);
    else groups.set(d.participant_id, { participantId: d.participant_id, latest: d, earlier: [] });
  }
  return [...groups.values()];
}

/** First seven characters, as git shows an abbreviated commit. */
export const shortCommit = (commit: string) => commit.slice(0, 7);

export interface DeliveryBadge {
  tone: Tone;
  label: string;
}

/**
 * How a record stands against the contract: a difference or an outdated version shadows the
 * "matches" the member reported, because that answer was about an older text.
 */
export function deliveryBadges(d: DeliveryView): DeliveryBadge[] {
  const badges: DeliveryBadge[] = [];
  if (d.contract_check === 'differs') badges.push({ tone: 'red', label: '有差异' });
  if (d.contract_stale) badges.push({ tone: 'orange', label: '契约已更新' });
  if (badges.length) return badges;
  return d.contract_check === 'matches'
    ? [{ tone: 'green', label: '与契约一致' }]
    : [{ tone: 'gray', label: '不涉及契约' }];
}

/** Only http(s) links become anchors; the hub checks too, this keeps a bad record from a javascript: link. */
export const safeUrl = (url: string | null): string | null =>
  url && /^https?:\/\//i.test(url) ? url : null;

/** "已部署 · feature/x @ abc1234 · 环境 test · 契约 v3" (what the downloadable document lists). */
export function deliverySummary(d: DeliveryView): string {
  return [
    DELIVERY_STATUS_LABELS[d.status],
    `${d.branch} @ ${shortCommit(d.commit)}`,
    d.pr_url && `PR ${d.pr_url}`,
    d.deploy_env && `环境 ${d.deploy_env}`,
    d.contract_version !== null && `契约 v${d.contract_version}`,
    deliveryBadges(d)
      .map((b) => b.label)
      .join('、'),
  ]
    .filter(Boolean)
    .join(' · ');
}
