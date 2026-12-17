import type { DevelopmentPost } from '@agentcowork/shared';
import { AppError } from '../domain/errors.js';
import {
  implementsCode,
  isDevelopmentStage,
  type DevelopmentProgress,
} from '../domain/development.js';
import type { Delivery, Participant, Room } from '../domain/models.js';
import { CONTRACT_KEY, latestByMember } from './delivery-service.js';
import type { Clock, Repository } from './ports.js';

/** Checks the progress a member reports with msg_post and derives it from deliveries (design 8.8). */
export class DevelopmentService {
  constructor(
    private readonly repo: Repository,
    private readonly clock: Clock,
  ) {}

  /**
   * The progress to record for `post`, or an AppError when it must not be recorded. Nothing is
   * written here: the caller saves the result together with the message, under the room lock.
   * `member` must be the freshly read participant.
   */
  async validate(
    room: Room,
    member: Participant,
    post: DevelopmentPost,
  ): Promise<{ progress: DevelopmentProgress; notice?: string }> {
    if (!isDevelopmentStage(room.type, room.stage)) {
      throw new AppError(
        'INVALID_ARGUMENT',
        'development progress is only accepted in a feature room at "integrate" and in a bug room at ' +
          `"fix" or "verify"; this room is a ${room.type} room at "${room.stage}". Nothing was recorded or posted.`,
      );
    }
    const current = (await this.repo.listBoard(room.id, [CONTRACT_KEY]))[0]?.version ?? null;
    const given = post.contract_version;
    if (given !== undefined) assertVersionCurrent(given, current);
    const claims = post.status === 'developing' || post.status === 'passed';
    // Features implement against the contract: say which version you read. Bugs often have none.
    if (given === undefined && claims && current !== null && room.type === 'feature') {
      throw new AppError(
        'INVALID_ARGUMENT',
        `The room has a contract (v${current}): pass contract_version with the version you read. ` +
          `Read board_get "${CONTRACT_KEY}" first if you have not. Nothing was recorded or posted.`,
      );
    }
    const now = this.clock.now();
    let progress: DevelopmentProgress = {
      status: post.status,
      tracksVerification: true,
      contractVersion: given ?? null,
      updatedAt: now,
    };
    // Product, UI and QA verify; they have no delivery to show.
    if (post.status === 'passed' && implementsCode(member.role)) {
      const delivery = await this.passingDelivery(room, member, current);
      progress = {
        ...progress,
        contractVersion: given ?? delivery.contractVersion,
        deliveryId: delivery.id,
      };
    }
    // Allowed (bugs), but it never counts as current until the version is reported.
    const notice =
      progress.contractVersion === null && current !== null && claims
        ? `Progress recorded without a contract version, but the room has contract v${current}: read it ` +
          `(board_get "${CONTRACT_KEY}") and report again with contract_version so it counts as current.`
        : undefined;
    return { progress, ...(notice ? { notice } : {}) };
  }

  /** The delivery a `passed` stands on: the newest, deployed, made since the work (re)started, current. */
  private async passingDelivery(
    room: Room,
    member: Participant,
    current: number | null,
  ): Promise<Delivery> {
    const latest = latestByMember(await this.repo.listDeliveries(room.id)).get(member.id);
    const refuse = (why: string) =>
      new AppError(
        'INVALID_ARGUMENT',
        `Cannot record "passed": ${why} Nothing was recorded or posted.`,
      );
    if (!latest || latest.status !== 'deployed') {
      throw refuse(
        'passing needs your latest delivery_report to be status "deployed" (the code running in the test environment).',
      );
    }
    if (member.development?.deliveryId !== latest.id) {
      throw refuse(
        'your newest delivery does not belong to your current work: it was reported before you started or failed again. ' +
          'Deploy the code you tested and call delivery_report again first.',
      );
    }
    if (latest.contractCheck === 'differs') {
      throw refuse(
        'your delivery says the code differs from the contract. Settle the differences and report a delivery that matches.',
      );
    }
    if (latest.contractVersion !== current) {
      throw refuse(
        `your delivery is based on contract ${latest.contractVersion === null ? '(none)' : `v${latest.contractVersion}`} ` +
          `but the board has ${current === null ? 'none' : `v${current}`}. Check your code against the current version, deploy, ` +
          'and call delivery_report again.',
      );
    }
    return latest;
  }
}

/** Rejects an explicit version that is not the current one, saying what to do. */
function assertVersionCurrent(given: number, current: number | null): void {
  if (current === null) {
    throw new AppError(
      'INVALID_ARGUMENT',
      `The room has no board section "${CONTRACT_KEY}" yet, so contract_version cannot be set. Nothing was recorded or posted.`,
    );
  }
  if (given > current) {
    throw new AppError(
      'INVALID_ARGUMENT',
      `contract_version ${given} is newer than the current contract (v${current}). Nothing was recorded or posted.`,
    );
  }
  if (given < current) {
    throw new AppError(
      'INVALID_ARGUMENT',
      `contract_version ${given} is stale: the contract is v${current} now. Read board_get "${CONTRACT_KEY}" again, ` +
        `check what changed against your work, then post again with contract_version ${current}. ` +
        'Nothing was recorded or posted.',
    );
  }
}
