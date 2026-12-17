import type {
  BasedOn,
  BoardGetInput,
  BoardSectionView,
  BoardUpdateInput,
  BoardUpdateResult,
  RepoInfo,
} from '@agentcowork/shared';
import { AppError } from '../domain/errors.js';
import {
  actorLabel,
  actorRef,
  type Actor,
  type BoardSection,
  type Principal,
  type Room,
} from '../domain/models.js';
import { describeStaleRef, staleRefs } from './board-refs.js';
import { redact, redactionWarning } from '../security/redact.js';
import type { Access } from './access.js';
import { checkContractBlocks } from './contract-check.js';
import { CONTRACT_KEY, type DeliveryService } from './delivery-service.js';
import type { Clock, Repository } from './ports.js';
import type { Thread } from './thread.js';
import { nameIndex } from './views.js';

const EXCERPT_CHARS = 160;

export class BoardService {
  constructor(
    private readonly repo: Repository,
    private readonly access: Access,
    private readonly thread: Thread,
    private readonly clock: Clock,
    private readonly deliveries?: DeliveryService,
  ) {}

  async get(input: BoardGetInput): Promise<{ sections: Record<string, BoardSectionView> }> {
    const room = await this.access.requireRoom(input.room);
    if (input.version !== undefined) {
      if (input.keys?.length !== 1) {
        throw new AppError('INVALID_ARGUMENT', 'version needs exactly one key in keys');
      }
      const key = input.keys[0]!;
      const past = (await this.repo.listBoardHistory(room.id, key)).find(
        (v) => v.version === input.version,
      );
      if (!past) {
        throw new AppError('NOT_FOUND', `Section "${key}" has no version ${input.version}`);
      }
      const names = nameIndex(await this.repo.listParticipants(room.id));
      return { sections: { [key]: toSectionView(past, names) } };
    }
    const sections = await this.repo.listBoard(room.id, input.keys);
    const names = nameIndex(await this.repo.listParticipants(room.id));
    return {
      sections: Object.fromEntries(sections.map((s) => [s.key, toSectionView(s, names)])),
    };
  }

  async history(roomRef: string, key: string): Promise<{ versions: BoardSectionView[] }> {
    const room = await this.access.requireRoom(roomRef);
    const versions = await this.repo.listBoardHistory(room.id, key);
    const names = nameIndex(await this.repo.listParticipants(room.id));
    return { versions: versions.map((s) => toSectionView(s, names)) };
  }

  /** Optimistic update: fails with VERSION_CONFLICT (carrying the current section) if stale. */
  async update(
    actor: Actor,
    roomId: string,
    input: { key: string; content: string; base_version: number },
    opts: { announce?: boolean } = {},
  ): Promise<BoardUpdateResult> {
    const { text, kinds } = redact(input.content);
    const basedOn = actor.kind === 'agent' ? basedOnOf(actor.participant.repo) : null;
    // Serialize revisions with authorizations, posts and delegation; announce outside the lock.
    const result = await this.thread.lock(roomId, async () => {
      const written = await this.repo.writeBoardSection(
        {
          roomId,
          key: input.key,
          content: text,
          updatedBy: actorRef(actor),
          updatedAt: this.clock.now(),
          basedOn,
        },
        input.base_version,
      );
      if (written.ok) await this.access.approvals.invalidate(roomId, input.key);
      return written;
    });
    if (!result.ok) {
      const names = nameIndex(await this.repo.listParticipants(roomId));
      throw new AppError(
        'VERSION_CONFLICT',
        `Section "${input.key}" is at version ${result.current?.version ?? 0}, not ${input.base_version}. ` +
          'Merge your change into the current content and retry with its version.',
        { current: result.current ? toSectionView(result.current, names) : null },
      );
    }
    // Only a warning: the write already happened (design 8.8).
    const masked = redactionWarning(input.content, text);
    const stale = staleRefs(await this.repo.listBoard(roomId), [input.key]);
    const warnings = [
      ...(input.key === CONTRACT_KEY ? checkContractBlocks(text) : []),
      ...(masked ? [masked] : []),
      ...(stale.length
        ? [
            `Outdated citations: ${stale.map(describeStaleRef).join('; ')}. Cite sections by key ` +
              '(e.g. "see contract §3") instead of by version, or update the version (design 6.2).',
          ]
        : []),
    ];
    const outcome: BoardUpdateResult = {
      key: input.key,
      version: result.section.version,
      ...(kinds.length ? { redacted: kinds } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
    if (opts.announce === false) return outcome;
    const version = result.section.version;
    let message =
      `${actorLabel(actor)} updated board section "${input.key}" ` +
      `(v${version}${basedOn ? `, based on ${describeBasedOn(basedOn)}` : ''}).`;
    const prior =
      basedOn?.branch && version > 1
        ? (await this.repo.listBoardHistory(roomId, input.key)).find(
            (v) => v.version === version - 1,
          )
        : undefined;
    const previous = prior?.basedOn;
    // Shared sections (test_plan, contract) are written by several repositories in turn, so
    // their branches differ by nature; only a change within one repository is worth a warning.
    const sameRepo =
      prior !== undefined && actor.kind === 'agent' && (await this.wroteSameRepo(prior, actor));
    if (sameRepo && basedOn?.branch && previous?.branch && previous.branch !== basedOn.branch) {
      message +=
        ` Heads-up: v${version - 1} was based on ${describeBasedOn(previous)}. ` +
        `If the target branch did not change on purpose, discuss it before building on v${version}; ` +
        `v${version - 1} stays in the board history (board_get with version: ${version - 1}).`;
    }
    await this.thread.system(roomId, message);
    if (input.key === CONTRACT_KEY) await this.deliveries?.noticeContractChange(roomId, version);
    return outcome;
  }

  /** Whether the previous version came from the same member or another member of its repository. */
  private async wroteSameRepo(
    prior: { updatedBy: string },
    actor: Extract<Actor, { kind: 'agent' }>,
  ): Promise<boolean> {
    if (prior.updatedBy === actor.participant.id) return true;
    const author = await this.repo.findParticipant(prior.updatedBy);
    const mine = actor.participant.repo?.name;
    return !!mine && author?.repo?.name === mine;
  }

  async updateByAgent(principal: Principal, input: BoardUpdateInput): Promise<BoardUpdateResult> {
    const { room, participant } = await this.access.requireParticipant(
      principal,
      input.room,
      input.participant_id,
    );
    assertWritable(room);
    return this.update({ kind: 'agent', principal, participant }, room.id, input);
  }

  async updateByHuman(
    principal: Principal,
    roomRef: string,
    name: string,
    input: { key: string; content: string; base_version: number },
  ): Promise<BoardUpdateResult> {
    const room = await this.access.requireRoom(roomRef);
    assertWritable(room);
    return this.update({ kind: 'human', principal, name }, room.id, input);
  }

  /** Version and first characters of every section, for room_join. */
  async summary(roomId: string): Promise<Record<string, { version: number; excerpt: string }>> {
    const sections = await this.repo.listBoard(roomId);
    return Object.fromEntries(
      sections.map((s) => [
        s.key,
        {
          version: s.version,
          excerpt:
            s.content.length > EXCERPT_CHARS ? `${s.content.slice(0, EXCERPT_CHARS)}…` : s.content,
        },
      ]),
    );
  }
}

function assertWritable(room: Room) {
  if (room.status === 'closed' || room.status === 'archived') {
    throw new AppError('ROOM_CLOSED', `Room is ${room.status}`);
  }
}

function basedOnOf(repo: RepoInfo | null): BasedOn | null {
  if (!repo?.branch && !repo?.head_commit) return null;
  return {
    ...(repo.branch ? { branch: repo.branch } : {}),
    ...(repo.head_commit ? { commit: repo.head_commit } : {}),
  };
}

/** "feature/a @ abc1234" (commit shortened to 7 chars). */
function describeBasedOn(b: BasedOn): string {
  const commit = b.commit?.slice(0, 7);
  return [b.branch, commit && (b.branch ? `@ ${commit}` : commit)].filter(Boolean).join(' ');
}

function toSectionView(s: BoardSection, names: Map<string, string>): BoardSectionView {
  const updatedBy = s.updatedBy.startsWith('human:')
    ? `${s.updatedBy.slice('human:'.length)} (human)`
    : (names.get(s.updatedBy) ?? s.updatedBy);
  return {
    key: s.key,
    content: s.content,
    version: s.version,
    updated_by: updatedBy,
    updated_at: new Date(s.updatedAt).toISOString(),
    ...(s.basedOn ? { based_on: s.basedOn } : {}),
  };
}
