import type {
  ClientInfo,
  FeedbackEventView,
  FeedbackIncidentKey,
  ListenerEvidence,
  FeedbackSource,
  FeedbackSubmitInput,
  FeedbackView,
  HumanFeedbackInput,
} from '@agentcowork/shared';
import { AppError } from '../domain/errors.js';
import {
  humanName,
  type Feedback,
  type Participant,
  type Principal,
  type Room,
} from '../domain/models.js';
import { logEvent } from '../infra/log.js';
import { redact } from '../security/redact.js';
import { HUB_VERSION } from '../version.js';
import type { Access } from './access.js';
import { newId, randomToken, sha256 } from './ids.js';
import { FIXED_IN_RE } from './feedback-state.js';
import type { Clock, FeedbackStats, Repository } from './ports.js';

const HOUR_MS = 3_600_000;
export const FEEDBACK_LIST_LIMIT = 200;
/** Events shown per feedback; the counts cover all of them. */
export const FEEDBACK_EVENT_VIEW_LIMIT = 10;
/** Hub-detected events per member per hour; separate from the manual limit. */
export const FEEDBACK_DETECT_PER_HOUR = 20;

export interface FeedbackQuery {
  /** Omit for every status. */
  status?: Feedback['status'];
  category?: Feedback['category'];
  source?: FeedbackSource;
}

export interface DetectInput {
  kind: FeedbackIncidentKey;
  member: Participant;
  room: Room;
  tool?: string;
  errorCode?: string;
  /** Becomes the event id, so a retried detection is counted once. */
  diagnosticId?: string;
  evidence?: ListenerEvidence;
  /** Extra content-free lines, e.g. how a sync conflict streak looked (design 8.2). */
  note?: string;
}

/** Fixed Chinese wording per detected problem; the hub only reports a lead, never a cause. */
const DETECTED: Record<FeedbackIncidentKey, string> = {
  listener_idle: '有待回答的问题，但成员长时间没有在监听',
  reconnect: '同一席位短时间内多次切换连接',
  seat_resume: '同一席位短时间内多次恢复身份',
  tool_failure: '同一工具连续出现内部异常',
  sync_loop: '连续多次同步失败',
  discussion_stall: '讨论长期存在明确阻塞',
};

const TOOL_RE = /^[a-z][a-z0-9_]{0,63}$/;
const CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const WORD_RE = /^[A-Za-z0-9._-]{1,40}$/;

const normalize = (text: string): string =>
  text
    .toLowerCase()
    .replace(/\b[0-9a-f]{12,}\b/g, '#')
    .replace(/[^\p{L}\p{N}#]+/gu, ' ')
    .trim();

/** Same key on the hub side and on an agent that names the incident, so the two merge. */
function incidentFingerprint(key: FeedbackIncidentKey, tool: string | null, code: string | null) {
  return sha256(key === 'tool_failure' ? `inc:${key}:${tool ?? ''}:${code ?? ''}` : `inc:${key}`);
}

/** Only plain tokens from a connected client reach a hub-detected event. */
function plainClient(client: ClientInfo | null): ClientInfo | null {
  if (!client) return null;
  const keep = (v?: string) => (v && WORD_RE.test(v) && !redact(v).kinds.length ? v : undefined);
  const name = keep(client.mcp_client?.name) ?? keep(client.name);
  if (!name) return null;
  return {
    name,
    version: keep(client.mcp_client?.version) ?? keep(client.version),
    mode: client.mode,
    skill_version: keep(client.skill_version),
  };
}

interface Occurrence {
  source: FeedbackSource;
  userId: string;
  reporter: string;
  category: Feedback['category'];
  title: string;
  detail: string;
  tool: string | null;
  errorCode: string | null;
  client: ClientInfo | null;
  recovered: boolean | null;
  dataAffected?: boolean;
  fingerprint: string;
  room: Room | null;
  participantId: string | null;
  eventId?: string;
  evidence?: ListenerEvidence;
  max: number;
}

/** Usage reports and hub-detected leads about the hub or skill itself (design 7.3, 7.3.1). */
export class FeedbackService {
  constructor(
    private readonly repo: Repository,
    private readonly access: Access,
    private readonly clock: Clock,
    private readonly perHour: number,
    private readonly detectPerHour = FEEDBACK_DETECT_PER_HOUR,
  ) {}

  async submit(principal: Principal, input: FeedbackSubmitInput): Promise<{ id: string }> {
    return this.submitAs('agent', principal, input);
  }

  private async submitAs(
    source: 'agent' | 'human',
    principal: Principal,
    input: FeedbackSubmitInput,
  ): Promise<{ id: string }> {
    let room: Room | null = null;
    let participantId: string | null = null;
    let reporter = principal.name;
    let registered: ClientInfo | null = null;
    if (input.participant_id && !input.room) {
      throw new AppError('INVALID_ARGUMENT', 'participant_id needs the room it belongs to');
    }
    if (input.room && input.participant_id) {
      const found = await this.access.requireParticipant(
        principal,
        input.room,
        input.participant_id,
      );
      room = found.room;
      participantId = found.participant.id;
      reporter = found.participant.displayName;
      registered = plainClient(found.participant.client);
    } else if (input.room) {
      room = await this.access.requireRoom(input.room);
    }

    const title = redact(input.title).text;
    const detail = redact(input.detail).text;
    const tool = input.tool ? redact(input.tool).text : null;
    const errorCode = input.error_code ? redact(input.error_code).text : null;
    let fingerprint: string;
    if (source === 'human') {
      // People write free text: only the same words again count as the same report.
      fingerprint = sha256(
        `human:${input.category}:${sha256(title.trim())}:${sha256(detail.trim())}`,
      );
    } else if (input.incident_key) {
      fingerprint = incidentFingerprint(
        input.incident_key,
        tool && TOOL_RE.test(tool) ? tool : null,
        errorCode && CODE_RE.test(errorCode) ? errorCode : null,
      );
    } else {
      fingerprint = sha256(
        `agent:${input.category}:${tool ?? ''}:${errorCode ?? ''}:${normalize(title)}`,
      );
    }
    const { id } = await this.record({
      source,
      userId: principal.userId,
      reporter,
      category: input.category,
      title,
      detail,
      tool,
      errorCode,
      client: input.client
        ? {
            ...input.client,
            mode: input.client.mode ?? registered?.mode,
            skill_version: input.client.skill_version ?? registered?.skill_version,
            version:
              input.client.version ?? input.client.mcp_client?.version ?? registered?.version,
          }
        : registered,
      recovered: input.recovered ?? null,
      dataAffected: input.data_affected === true,
      fingerprint,
      room,
      participantId,
      max: this.perHour,
    });
    return { id };
  }

  /** A person on the Web feedback page: same checks and limits, reported as "<name> (human)". */
  async submitByHuman(principal: Principal, input: HumanFeedbackInput): Promise<{ id: string }> {
    const { name, ...rest } = input;
    const who = humanName(name, 'Web');
    return this.submitAs('human', { ...principal, name: `${who} (human)` }, rest);
  }

  /**
   * A lead the hub found by itself. Does not touch the member or read message text, has its own
   * limit, and throws TOO_MANY when over it; callers must not let a failure reach the user.
   */
  async detect(input: DetectInput): Promise<{ id: string; eventId: string }> {
    const { kind, member, room } = input;
    const tool = input.tool && TOOL_RE.test(input.tool) ? input.tool : null;
    const errorCode = input.errorCode && CODE_RE.test(input.errorCode) ? input.errorCode : null;
    const lines = [
      'Hub 自动检测到的待分析线索，不是故障结论。',
      '',
      `- 现象：${DETECTED[kind]}`,
      ...(tool ? [`- 工具：${tool}`] : []),
      ...(errorCode ? [`- 错误码：${errorCode}`] : []),
      ...(input.note ? [input.note.slice(0, 600)] : []),
    ];
    return this.record({
      source: 'hub',
      userId: member.id,
      reporter: 'Hub (auto)',
      category: 'bug',
      title: `[自动] ${DETECTED[kind]}`,
      detail: lines.join('\n'),
      tool,
      errorCode,
      client: plainClient(member.client),
      recovered: false,
      evidence: kind === 'listener_idle' ? input.evidence : undefined,
      fingerprint: incidentFingerprint(kind, tool, errorCode),
      room,
      participantId: member.id,
      eventId:
        input.diagnosticId && ID_RE.test(input.diagnosticId) ? input.diagnosticId : undefined,
      max: this.detectPerHour,
    });
  }

  /** The problem a hub-detected event reported went away on its own. */
  async recover(eventId: string): Promise<void> {
    const feedbackId = await this.repo.markFeedbackEventRecovered(eventId);
    if (feedbackId) {
      logEvent('feedback_event', {
        feedback_id: feedbackId,
        event_id: eventId,
        source: 'hub',
        status: 'recovered',
      });
    }
  }

  private async record(o: Occurrence): Promise<{ id: string; eventId: string }> {
    const now = this.clock.now();
    const eventId = o.eventId ?? `e_${randomToken(12)}`;
    const id = newId('f');
    const result = await this.repo.recordFeedback({
      row: {
        id,
        category: o.category,
        title: o.title,
        detail: o.detail,
        tool: o.tool,
        errorCode: o.errorCode,
        roomId: o.room?.id ?? null,
        participantId: o.participantId,
        userId: o.userId,
        reporter: o.reporter,
        client: o.client,
        status: 'open',
        note: null,
        createdAt: now,
        resolvedAt: null,
        fingerprint: o.fingerprint,
        lastSeenAt: now,
        regression: false,
        fixedIn: null,
        dataAffected: o.dataAffected === true,
      },
      event: {
        id: eventId,
        feedbackId: id,
        at: now,
        source: o.source,
        userId: o.userId,
        hubVersion: HUB_VERSION,
        roomId: o.room?.id ?? null,
        roomType: o.room?.type ?? null,
        stage: o.room?.stage ?? null,
        participantId: o.participantId,
        client: o.client,
        tool: o.tool,
        errorCode: o.errorCode,
        recovered: o.recovered,
        evidence: o.evidence ?? null,
        detail: o.detail,
      },
      limit: {
        sources: o.source === 'hub' ? ['hub'] : ['agent', 'human'],
        since: now - HOUR_MS,
        max: o.max,
      },
    });
    if (result.status === 'limited') {
      logEvent('feedback_event', { source: o.source, status: 'limited' });
      throw new AppError('TOO_MANY', `At most ${o.max} feedback reports per hour; try again later`);
    }
    logEvent('feedback_event', {
      feedback_id: result.feedbackId,
      event_id: result.eventId,
      source: o.source,
      status: result.status,
    });
    return { id: result.feedbackId, eventId: result.eventId };
  }

  async list(query: FeedbackQuery): Promise<{ feedback: FeedbackView[]; open_count: number }> {
    const rows = await this.repo.listFeedback({ ...query, limit: FEEDBACK_LIST_LIMIT });
    return {
      feedback: await this.toViews(rows),
      open_count: await this.repo.countFeedback('open'),
    };
  }

  async update(
    id: string,
    patch: { status: Feedback['status']; note?: string; fixed_in?: string },
  ): Promise<FeedbackView> {
    const row = await this.repo.findFeedback(id);
    if (!row) throw new AppError('NOT_FOUND', `Feedback "${id}" not found`);
    if (patch.fixed_in !== undefined && !FIXED_IN_RE.test(patch.fixed_in)) {
      throw new AppError('INVALID_ARGUMENT', 'fixed_in must look like 0.15.0');
    }
    const update: Partial<
      Pick<Feedback, 'status' | 'note' | 'resolvedAt' | 'regression' | 'fixedIn'>
    > = {
      status: patch.status,
      resolvedAt: patch.status === 'open' ? null : (row.resolvedAt ?? this.clock.now()),
    };
    // Once a person has handled it again, it is no longer a suspected regression.
    if (patch.status !== 'open') update.regression = false;
    // fixed_in is history: only a new `fixed` call changes it; other statuses keep it.
    if (patch.status === 'fixed' && patch.fixed_in !== undefined) update.fixedIn = patch.fixed_in;
    if (patch.note !== undefined) update.note = redact(patch.note).text;
    await this.repo.updateFeedback(id, update);
    logEvent('feedback_event', { feedback_id: id, source: 'human', status: `set_${patch.status}` });
    const [view] = await this.toViews([{ ...row, ...update }]);
    return view!;
  }

  private async toViews(rows: Feedback[]): Promise<FeedbackView[]> {
    const stats = await this.repo.feedbackStats(rows.map((r) => r.id));
    const slugs = new Map<string, { id: string; slug: string } | null>();
    const slugOf = async (roomId: string | null) => {
      if (!roomId) return null;
      if (!slugs.has(roomId)) {
        const room = await this.repo.findRoom(roomId);
        slugs.set(roomId, room ? { id: room.id, slug: room.slug } : null);
      }
      return slugs.get(roomId) ?? null;
    };
    const views: FeedbackView[] = [];
    for (const row of rows) {
      const room = await slugOf(row.roomId);
      const found = stats.get(row.id);
      let total: FeedbackStats;
      let events: FeedbackEventView[];
      if (found) {
        total = found;
        events = [];
        for (const e of await this.repo.listFeedbackEvents(row.id, FEEDBACK_EVENT_VIEW_LIMIT)) {
          events.push({
            id: e.id,
            at: new Date(e.at).toISOString(),
            source: e.source,
            hub_version: e.hubVersion,
            room: (await slugOf(e.roomId))?.slug ?? null,
            room_type: e.roomType,
            stage: e.stage,
            client: e.client,
            tool: e.tool,
            error_code: e.errorCode,
            recovered: e.recovered,
            ...(e.evidence ? { evidence: e.evidence } : {}),
            ...(e.detail ? { detail: e.detail } : {}),
          });
        }
      } else {
        // Reported before events existed: one occurrence, rebuilt from the row itself.
        const source: FeedbackSource = row.reporter.endsWith(' (human)') ? 'human' : 'agent';
        total = {
          occurrences: 1,
          roomCount: row.roomId ? 1 : 0,
          memberCount: row.participantId ? 1 : 0,
          lastSeenAt: row.lastSeenAt ?? row.createdAt,
          sources: [source],
        };
        events = [
          {
            id: `legacy_${row.id}`,
            at: new Date(row.createdAt).toISOString(),
            source,
            hub_version: 'unknown',
            room: room?.slug ?? null,
            room_type: null,
            stage: null,
            client: row.client,
            tool: row.tool,
            error_code: row.errorCode,
            recovered: null,
          },
        ];
      }
      views.push({
        id: row.id,
        category: row.category,
        title: row.title,
        detail: row.detail,
        tool: row.tool,
        error_code: row.errorCode,
        room,
        participant_id: row.participantId,
        reporter: row.reporter,
        client: row.client,
        status: row.status,
        note: row.note,
        created_at: new Date(row.createdAt).toISOString(),
        resolved_at: row.resolvedAt === null ? null : new Date(row.resolvedAt).toISOString(),
        sources: total.sources,
        occurrences: total.occurrences,
        room_count: total.roomCount,
        member_count: total.memberCount,
        last_seen_at: new Date(total.lastSeenAt).toISOString(),
        regression: row.regression,
        fixed_in: row.fixedIn ?? null,
        data_affected: row.dataAffected === true,
        events,
      });
    }
    return views;
  }
}
