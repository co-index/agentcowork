import type { Principal } from '../../domain/models.js';
import type { AuthProvider } from '../../services/ports.js';

/**
 * AGENTCOWORK_AUTH=optional (design 11.4), phase (a) of moving from no auth to token auth:
 * a valid token is accepted and identifies the caller, no token is allowed as anonymous, and a
 * token that does not match is rejected, so a typo does not silently turn into anonymous access.
 * The principal is the same shared one either way; only `anonymous` differs.
 */
export class OptionalTokenAuth implements AuthProvider {
  constructor(private readonly inner: AuthProvider) {}

  async authenticate(bearerToken: string | undefined): Promise<Principal | undefined> {
    if (bearerToken === undefined) {
      return { userId: 'host', name: 'host', scope: 'host', anonymous: true };
    }
    const principal = await this.inner.authenticate(bearerToken);
    return principal && { ...principal, anonymous: false };
  }
}
