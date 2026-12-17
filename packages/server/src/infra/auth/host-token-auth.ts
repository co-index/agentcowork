import type { Principal } from '../../domain/models.js';
import { randomToken, sha256 } from '../../services/ids.js';
import type { AuthProvider } from '../../services/ports.js';

/** Everyone holding the shared token, or everyone at all when auth is off, acts as this principal. */
const SHARED_PRINCIPAL: Principal = { userId: 'host', name: 'host', scope: 'host' };

/** Shared bearer-token authentication for Host and the early Server bootstrap mode. */
export class BootstrapTokenAuth implements AuthProvider {
  private readonly tokenHash: string;

  constructor(readonly token: string) {
    this.tokenHash = sha256(token);
  }

  async authenticate(bearerToken: string | undefined): Promise<Principal | undefined> {
    if (bearerToken === undefined || sha256(bearerToken) !== this.tokenHash) return undefined;
    return { ...SHARED_PRINCIPAL };
  }
}

/** Host mode generates an invite token unless the caller supplies one. */
export class HostTokenAuth extends BootstrapTokenAuth {
  constructor(token: string = `acw_host_${randomToken(24)}`) {
    super(token);
  }
}

/**
 * AGENTCOWORK_AUTH=none (design 11.3): accepts every request, with or without a token.
 * Only for a Server that is reachable from a trusted network alone.
 */
export class OpenAccessAuth implements AuthProvider {
  async authenticate(): Promise<Principal> {
    return { ...SHARED_PRINCIPAL };
  }
}
