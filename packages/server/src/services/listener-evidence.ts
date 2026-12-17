import type { ListenerEvidence } from '@agentcowork/shared';
import type { Participant } from '../domain/models.js';
import type { Access } from './access.js';

const iso = (at: number) => new Date(at).toISOString();

/** Only use facts observed by the hub. In particular, a stale timestamp alone cannot tell us
 * whether a client disconnected, was waiting for its owner, or crashed before a restart. */
export function listenerEvidence(
  access: Access,
  member: Participant,
  atBoot: Participant['status'] | undefined,
  since: number,
  owed: number[],
): ListenerEvidence {
  const state = access.presence(member)?.state;
  const lastCall = access.lastCallAtOf(member);
  const closed = member.status === 'offline' ? access.closedAtOf(member.id) : undefined;
  const lastWait = access.lastWaitAtOf(member.id);
  let reason: ListenerEvidence['reason'] = 'unknown';
  if (closed !== undefined && closed >= lastCall) reason = 'client_closed';
  else if (state === 'interrupted') reason = 'interrupted';
  else if (state === 'renewing') reason = 'not_renewed';
  else if (atBoot === 'offline' && member.status === 'offline') reason = 'offline_before_restart';
  else if (atBoot === 'waiting') reason = 'not_resumed';
  return {
    role: member.role.startsWith('custom:') ? 'custom' : member.role,
    reason,
    last_active_at: iso(lastCall),
    ...(closed !== undefined && { closed_at: iso(closed) }),
    ...(lastWait !== undefined && { last_wait_at: iso(lastWait) }),
    since: iso(since),
    owed_seqs: owed.slice(0, 100),
  };
}
