import {
  LIMITS,
  type KnowledgeSearchInput,
  type RelatedRoom,
  type RepoProfilePutInput,
  type RepoProfileSummary,
  type RepoProfileView,
  type SearchHit,
  type SearchResult,
} from '@agentcowork/shared';
import { AppError } from '../domain/errors.js';
import { humanName, type Participant, type RepoProfile, type Room } from '../domain/models.js';
import { redact } from '../security/redact.js';
import type { Clock, Repository } from './ports.js';

const DEFAULT_LIMIT = 20;
const MIN_QUERY_CHARS = 2;
const EXCERPT_BEFORE = 80;
const EXCERPT_AFTER = 120;
const RELATED_MAX = 5;
const RELATED_EXCERPT_CHARS = 300;
const DECISIONS_KEY = 'decisions';
const TOPIC_KEY = 'topic';

/** What room_join / room_create add from the cross-room knowledge (design 8.9). */
export interface JoinKnowledge {
  related_rooms?: RelatedRoom[];
  related_rooms_hint?: string;
  repo_profiles?: Record<string, RepoProfileView>;
}

/** Cross-room search, related rooms and repository profiles (design 8.9). */
export class KnowledgeService {
  constructor(
    private readonly repo: Repository,
    private readonly clock: Clock,
  ) {}

  /** knowledge_search: hits for `query`, and the profile of `repo` when asked. */
  async search(input: KnowledgeSearchInput): Promise<SearchResult> {
    const query = input.query?.trim() ?? '';
    const repoName = input.repo?.trim() || undefined;
    if (!query && !repoName) {
      throw new AppError('INVALID_ARGUMENT', 'Give a query, a repo, or both.');
    }
    const hits = query ? await this.searchHits(query, input.limit) : [];
    if (!repoName) return { hits };
    const profile = await this.repo.getRepoProfile(repoName);
    return { hits, profile: profile ? await this.profileView(profile) : null };
  }

  /** Newest first matches over every room's board and messages, with excerpts. */
  async searchHits(query: string, limit = DEFAULT_LIMIT): Promise<SearchHit[]> {
    const q = query.trim();
    if (q.length < MIN_QUERY_CHARS) {
      throw new AppError(
        'INVALID_ARGUMENT',
        `query needs at least ${MIN_QUERY_CHARS} characters after trimming`,
      );
    }
    const max = Math.min(Math.max(1, Math.trunc(limit)), LIMITS.searchLimitMax);
    const matches = await this.repo.searchText(q, max);
    return matches.map((m) => ({
      room: {
        slug: m.room.slug,
        title: m.room.title,
        type: m.room.type,
        stage: m.room.stage,
        status: m.room.status,
      },
      source: m.source,
      ...(m.key !== null ? { key: m.key } : {}),
      ...(m.seq !== null ? { seq: m.seq } : {}),
      excerpt: excerptAround(m.text, q),
      updated_at: new Date(m.updatedAt).toISOString(),
    }));
  }

  /**
   * Related rooms and repository profiles for a join result. `members` are all participants of
   * the room, the caller included; members that left do not count.
   */
  async forJoin(room: Room, members: Participant[]): Promise<JoinKnowledge> {
    const names = [
      ...new Set(
        members.filter((m) => m.status !== 'left' && m.repo?.name).map((m) => m.repo!.name),
      ),
    ];
    if (names.length === 0) return {};
    const out: JoinKnowledge = {};
    const related = await this.related(room, names);
    if (related.length > 0) {
      out.related_rooms = related;
      out.related_rooms_hint =
        'Past rooms that touched these repositories are in related_rooms; when one looks relevant, ' +
        'read its decisions with board_get({ room: slug }) before you plan, instead of redoing them.';
    }
    const profiles: Record<string, RepoProfileView> = {};
    for (const name of names) {
      const profile = await this.repo.getRepoProfile(name);
      if (profile) profiles[name] = await this.profileView(profile);
    }
    if (Object.keys(profiles).length > 0) out.repo_profiles = profiles;
    return out;
  }

  private async related(room: Room, names: string[]): Promise<RelatedRoom[]> {
    const rows = await this.repo.findRoomsByRepoNames(names, room.id);
    const byRoom = new Map<string, { room: Room; repos: Set<string> }>();
    for (const { room: other, repo } of rows) {
      const entry = byRoom.get(other.id) ?? { room: other, repos: new Set<string>() };
      entry.repos.add(repo);
      byRoom.set(other.id, entry);
    }
    const ranked = [...byRoom.values()]
      .sort((a, b) => b.repos.size - a.repos.size || b.room.lastMessageAt - a.room.lastMessageAt)
      .slice(0, RELATED_MAX);
    const out: RelatedRoom[] = [];
    for (const { room: other, repos } of ranked) {
      const excerpt = await this.decisionsExcerpt(other);
      out.push({
        slug: other.slug,
        title: other.title,
        type: other.type,
        stage: other.stage,
        status: other.status,
        last_message_at: other.lastMessageAt ? new Date(other.lastMessageAt).toISOString() : null,
        repos: [...repos].sort(),
        ...(excerpt ? { decisions_excerpt: excerpt } : {}),
      });
    }
    return out;
  }

  private async decisionsExcerpt(room: Room): Promise<string | undefined> {
    const keys = room.type === 'discussion' ? [DECISIONS_KEY, TOPIC_KEY] : [DECISIONS_KEY];
    const sections = await this.repo.listBoard(room.id, keys);
    const section = keys.map((k) => sections.find((s) => s.key === k)).find((s) => s?.content);
    if (!section) return undefined;
    const text = section.content;
    return text.length > RELATED_EXCERPT_CHARS ? `${text.slice(0, RELATED_EXCERPT_CHARS)}…` : text;
  }

  /**
   * Replaces the profile of the leaving member's repository. Throws INVALID_ARGUMENT before
   * anything is stored when the member has no repository. Returns the new version.
   */
  async saveFromMember(room: Room, participant: Participant, content: string): Promise<number> {
    const name = this.requireRepoName(participant);
    const saved = await this.write(name, redact(content).text, participant.displayName, room.id);
    return saved.version;
  }

  /** Fails early (before leaving) when a profile was given but the member has no repository. */
  requireRepoName(participant: Participant): string {
    const name = participant.repo?.name;
    if (!name) {
      throw new AppError(
        'INVALID_ARGUMENT',
        'repo_profile describes a repository, but you did not pass repo in room_join. ' +
          'Leave without repo_profile, or rejoin with repo first.',
      );
    }
    return name;
  }

  async listProfiles(): Promise<{ repos: RepoProfileSummary[] }> {
    const rows = await this.repo.listRepoProfiles();
    const slugs = await this.slugIndex(rows);
    return {
      repos: rows.map((p) => {
        const { content: _content, ...rest } = this.toView(p, slugs.get(p.roomId ?? ''));
        return rest;
      }),
    };
  }

  async getProfile(name: string): Promise<RepoProfileView> {
    const profile = await this.repo.getRepoProfile(name);
    if (!profile) throw new AppError('NOT_FOUND', `Repository "${name}" has no profile yet`);
    return this.profileView(profile);
  }

  /** Human edit with an optimistic lock; `base_version` 0 creates the profile. */
  async putByHuman(name: string, input: RepoProfilePutInput): Promise<RepoProfileView> {
    const repoName = name.trim();
    if (!repoName || repoName.length > 200) {
      throw new AppError('INVALID_ARGUMENT', 'Repository name must be 1-200 characters');
    }
    const who = `${humanName(input.name)} (human)`;
    const result = await this.repo.writeRepoProfile(
      {
        repo: repoName,
        content: redact(input.content).text,
        updatedBy: who,
        roomId: null,
        updatedAt: this.clock.now(),
      },
      input.base_version,
    );
    if (!result.ok) {
      throw new AppError(
        'VERSION_CONFLICT',
        `The profile of "${repoName}" is at version ${result.current?.version ?? 0}, not ${input.base_version}. ` +
          'Merge your change into the current content and retry with its version.',
        { current: result.current ? await this.profileView(result.current) : null },
      );
    }
    return this.profileView(result.profile);
  }

  /** Last writer wins for agents (the profile is replaced as a whole); retries a racing write. */
  private async write(
    repoName: string,
    content: string,
    updatedBy: string,
    roomId: string,
  ): Promise<RepoProfile> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.repo.getRepoProfile(repoName);
      const result = await this.repo.writeRepoProfile(
        { repo: repoName, content, updatedBy, roomId, updatedAt: this.clock.now() },
        current?.version ?? 0,
      );
      if (result.ok) return result.profile;
    }
    throw new AppError('VERSION_CONFLICT', `The profile of "${repoName}" is being edited; retry`);
  }

  private async profileView(p: RepoProfile): Promise<RepoProfileView> {
    const room = p.roomId ? await this.repo.findRoom(p.roomId) : undefined;
    return this.toView(p, room?.slug);
  }

  private toView(p: RepoProfile, slug: string | undefined): RepoProfileView {
    return {
      repo: p.repo,
      content: p.content,
      version: p.version,
      updated_by: p.updatedBy,
      ...(slug ? { room: slug } : {}),
      updated_at: new Date(p.updatedAt).toISOString(),
    };
  }

  private async slugIndex(rows: RepoProfile[]): Promise<Map<string, string>> {
    const slugs = new Map<string, string>();
    for (const id of new Set(rows.map((r) => r.roomId).filter((x): x is string => !!x))) {
      const room = await this.repo.findRoom(id);
      if (room) slugs.set(id, room.slug);
    }
    return slugs;
  }
}

/** ~80 characters before and ~120 after the first match, "…" where the text was cut. */
export function excerptAround(text: string, query: string): string {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  const index = at < 0 ? 0 : at;
  const start = Math.max(0, index - EXCERPT_BEFORE);
  const end = Math.min(text.length, index + query.length + EXCERPT_AFTER);
  return (
    (start > 0 ? '…' : '') +
    text.slice(start, end).replace(/\s+/g, ' ').trim() +
    (end < text.length ? '…' : '')
  );
}
