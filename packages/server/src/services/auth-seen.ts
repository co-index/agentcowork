import type { Clock, Repository } from './ports.js';

export const AUTH_SEEN_DAYS = 7;

export interface AuthSeenReport {
  /** MCP sessions opened without a token in the window. */
  anonymous_sessions_7d: number;
  /** MCP sessions opened with a valid token in the window. */
  token_sessions_7d: number;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Counts MCP sessions by how they authenticated, so the operator can see when every client has
 * moved to a token and `AGENTCOWORK_AUTH` can go to `token` (design 11.4). Persisted per UTC day.
 */
export class AuthSeen {
  constructor(
    private readonly repo: Repository,
    private readonly clock: Clock,
  ) {}

  async record(anonymous: boolean): Promise<void> {
    await this.repo.bumpAuthSeen(dayOf(this.clock.now()), anonymous ? 'anonymous' : 'token');
  }

  async report(): Promise<AuthSeenReport> {
    // Today plus the six days before it.
    const since = dayOf(this.clock.now() - (AUTH_SEEN_DAYS - 1) * 86_400_000);
    const seen = await this.repo.authSeenSince(since);
    return { anonymous_sessions_7d: seen.anonymous ?? 0, token_sessions_7d: seen.token ?? 0 };
  }
}
