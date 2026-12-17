import type { ApprovalView, MsgPostInput } from '@agentcowork/shared';
import { implementsCode, isDevelopmentStage } from '../domain/development.js';
import { AppError } from '../domain/errors.js';
import {
  handleOf,
  isWebSeat,
  type DevelopmentApproval,
  type Participant,
  type Room,
} from '../domain/models.js';
import { protocolOf } from '../domain/protocol.js';
import { CONTRACT_KEY } from './delivery-service.js';
import { randomToken, sha256 } from './ids.js';
import type { Repository } from './ports.js';

export function beforeDevelopment(room: Room) {
  return (
    (room.type === 'feature' && room.stage === 'finalize') ||
    (room.type === 'bug' && room.stage === 'locate')
  );
}

export function approvalView(room: Room, p: Participant): ApprovalView | undefined {
  if (
    isWebSeat(p) ||
    !implementsCode(p.role) ||
    p.status === 'left' ||
    room.status === 'closed' ||
    room.status === 'archived' ||
    !(beforeDevelopment(room) || isDevelopmentStage(room.type, room.stage))
  )
    return;
  if (!p.approval) return protocolOf(room) >= 2 ? { state: 'required' } : undefined;
  const { state, mode, started } = p.approval;
  return { state, ...(mode && { mode }), ...(state === 'approved' && { started: !!started }) };
}

export function invalidateActive(p: Participant): DevelopmentApproval | undefined {
  if (p.approval?.state === 'approved' || p.approval?.state === 'waiting')
    return { state: 'required' };
  return undefined;
}

function denied(): never {
  throw new AppError(
    'FORBIDDEN',
    'No matching local development confirmation. Keep listening; do not edit, delegate or start a developer. Check your seat, current scope and local user choice.',
  );
}

interface Change {
  record: DevelopmentApproval;
  token?: string;
}

/** The request credential and the approved task credential are distinct. Neither authenticates a human. */
export class DevelopmentApprovals {
  private readonly drivers = new Map<string, string>();
  constructor(private readonly repo: Repository) {}

  bind(id: string, driver?: string) {
    if (driver) this.drivers.set(id, driver);
    else this.drivers.delete(id);
  }

  /** Called under the room lock. Invalidate no other repository's plan. */
  async invalidate(roomId: string, key?: string) {
    if (key && key !== CONTRACT_KEY && key !== 'bug.fix' && !key.startsWith('plan.')) return;
    const room = await this.repo.findRoom(roomId);
    if (!room) return;
    for (const p of await this.repo.listParticipants(roomId)) {
      if (key && key !== CONTRACT_KEY && key !== planKey(room, p)) continue;
      const approval = invalidateActive(p);
      if (approval) await this.repo.updateParticipant(p.id, { approval });
    }
  }

  canGuard(p: Participant, driver: string): boolean {
    return (
      p.approval?.state === 'approved' &&
      p.approval.mode === 'primary' &&
      !!p.approval.started &&
      this.drivers.get(p.id) === driver
    );
  }

  assertDelegate(p: Participant, driver: string, token?: string) {
    if (!this.canGuard(p, driver) || !token || p.approval?.tokenHash !== sha256(token)) denied();
  }

  /** Validation only. Persist the proposed change atomically with the strictly synced post. */
  async prepare(
    room: Room,
    p: Participant,
    input: MsgPostInput,
    driver?: string,
  ): Promise<Change | undefined> {
    const a = input.approval;
    const start = input.development?.status === 'developing';
    const old = p.approval;
    if (input.approval_token && !start)
      throw new AppError('INVALID_ARGUMENT', 'approval_token is for developing only.');
    if (!a && !start) {
      if (
        input.development &&
        old?.state === 'approved' &&
        (old.started || input.development.status !== 'pending')
      )
        return { record: { state: 'finished' } };
      return;
    }
    // Old rooms can still record legacy progress, never a guardian grant.
    if (!a && protocolOf(room) < 2 && !old && !input.approval_token) return;
    if (driver && !this.drivers.has(p.id))
      throw new AppError(
        'FORBIDDEN',
        'No local confirmation session after restart. Rejoin with your own participant_id first, then request a fresh choice.',
      );
    if (
      !driver ||
      this.drivers.get(p.id) !== driver ||
      !implementsCode(p.role) ||
      isWebSeat(p) ||
      input.guard_token ||
      (p.listenerLease && p.listenerLease.state !== 'primary')
    )
      denied();
    if (!a) {
      if (
        old?.state !== 'approved' ||
        !input.approval_token ||
        old.tokenHash !== sha256(input.approval_token)
      )
        denied();
      return { record: { ...old, started: true } };
    }
    if (
      input.kind !== 'chat' ||
      input.ready !== undefined ||
      input.development ||
      (input.away && a.action !== 'request')
    )
      throw new AppError(
        'INVALID_ARGUMENT',
        'Use a separate chat for approval, without ready or progress. Only request may include away.',
      );
    if (!beforeDevelopment(room) && !isDevelopmentStage(room.type, room.stage))
      throw new AppError(
        'INVALID_ARGUMENT',
        'Discuss first. Ask for local confirmation at finalize / locate or in a development stage.',
      );
    if (a.action === 'finish') {
      if (old?.state !== 'approved') denied();
      return { record: { state: 'finished' } };
    }
    if (a.action === 'request') {
      const plan = planKey(room, p);
      const sections = await this.repo.listBoard(room.id, [CONTRACT_KEY, plan]);
      const version = (key: string) => sections.find((s) => s.key === key)?.version ?? 0;
      if (a.contract_version !== version(CONTRACT_KEY) || a.plan_version !== version(plan))
        throw new AppError(
          'INVALID_ARGUMENT',
          'Read the current contract and plan again before asking your local user.',
        );
      return issue({ state: 'waiting' });
    }
    if (old?.state !== 'waiting' || old.tokenHash !== sha256(a.token)) denied();
    if (a.action === 'defer') return { record: { state: 'deferred' } };
    if (a.action === 'revise') return { record: { state: 'revising' } };
    if (a.action === 'primary' && p.client?.mode !== 'foreground') denied();
    return issue({ state: 'approved', mode: a.action });
  }
}

function planKey(room: Room, p: Participant) {
  return room.type === 'bug' ? 'bug.fix' : `plan.${handleOf(p)}`;
}

function issue(view: ApprovalView): Change {
  const token = `acw_approval_${randomToken(32)}`;
  return { record: { ...view, tokenHash: sha256(token) }, token };
}
