import { createHash } from "node:crypto";
import { Inject, Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import { CredentialsService } from "../../credentials/credentials.service";
import { VenyaClient, VenyaSessionExpiredError, canonicalServerUrl, type VenyaClientOptions } from "./venya-client";

/** What a stored VENYA_AGENT credential decrypts to, plus which row it
 * came from. */
export interface VenyaConnection {
  serverUrl: string;
  accessToken: string;
  caCertPath?: string;
  /** The credential row this session is stored in. Absent only while a
   * session is being verified, before it has been stored at all. */
  credentialId?: string;
}

interface LiveSession {
  client: VenyaClient;
  /** Every key this session can currently be found under. */
  keys: Set<string>;
  credentialId?: string;
  /** Digests of every token this session has held. A token offered for
   * this session that is NOT in here did not come from this process. */
  history: Set<string>;
  /** Digest of the token the credential store is believed to hold. */
  storedDigest?: string;
  /** Serializes writes to the credential store. */
  persisting: Promise<void>;
  /** The store is known (or feared) to be behind the live token. */
  dirty: boolean;
}

const MAX_UNSTORED_SESSIONS = 32;
const MAX_DEAD_SESSIONS = 256;
const TOKEN_FIELD = "accessToken";

/**
 * The one place a live venya session exists in this process.
 *
 * Connectors are stateless — each call is handed a freshly decrypted
 * credential — but a venya session is not: when venya renews a session
 * it issues a new access token and kills the old one. If every call
 * built its own client from the stored token, two calls would race each
 * other's renewal (the loser's token is already dead → a false "session
 * expired"), and a renewed token would be lost when the call returned.
 *
 * So a session is identified by the credential ROW it is stored in, not
 * by whichever token a caller happens to be holding:
 *  - every caller for that row gets the same client;
 *  - after each renewal the row is rewritten with the client's CURRENT
 *    token — by row id, with retries, so one failed write is repaired by
 *    the next instead of leaving the row permanently behind;
 *  - a token offered for the row that this process never held means
 *    another holder (a second TRACE process) renewed the session — the
 *    client follows it, and before a session is ever declared expired
 *    the row is re-read for exactly that case.
 *
 * A session venya has definitively ended is remembered as dead, so the
 * poller doesn't re-present a dead token on every tick; a person
 * re-authenticating produces a new row, which is simply a new session.
 */
@Injectable()
export class VenyaSessionRegistry implements OnModuleDestroy {
  private readonly logger = new Logger(VenyaSessionRegistry.name);
  private readonly live = new Map<string, LiveSession>();
  /** credential id (or unstored-session key) → digests of its dead tokens */
  private readonly dead = new Map<string, Set<string>>();

  constructor(@Inject(CredentialsService) private readonly credentials: CredentialsService) {}

  /** Seam for tests to supply a client without a real transport. */
  protected createClient(options: VenyaClientOptions): VenyaClient {
    return new VenyaClient(options);
  }

  /** Waits between attempts to save a renewed token. Overridden in tests. */
  protected retryDelaysMs(): number[] {
    return [0, 500, 2_000];
  }

  /** The shared client for the session `connection` belongs to. Throws
   * VenyaSessionExpiredError without touching the network if that
   * session is already known to be over. */
  clientFor(connection: VenyaConnection): VenyaClient {
    const key = sessionKey(connection);
    const presented = digest(connection.accessToken);
    if (this.dead.get(key)?.has(presented)) throw new VenyaSessionExpiredError();

    const existing = this.live.get(key);
    if (existing) {
      if (existing.credentialId && !existing.history.has(presented)) {
        // The stored row holds a token this process never saw: another
        // holder of the same stored session renewed it. Follow it.
        existing.client.adoptToken(connection.accessToken);
        existing.history.add(presented);
        existing.storedDigest = presented;
      }
      if (existing.dirty) this.schedulePersist(existing);
      return existing.client;
    }

    const session: LiveSession = {
      keys: new Set([key]),
      credentialId: connection.credentialId,
      history: new Set([presented]),
      storedDigest: connection.credentialId ? presented : undefined,
      persisting: Promise.resolve(),
      dirty: false,
      client: undefined as unknown as VenyaClient,
    };
    session.client = this.createClient({
      serverUrl: connection.serverUrl,
      accessToken: connection.accessToken,
      caCertPath: connection.caCertPath,
      onTokenRotated: (next) => this.onRotated(session, connection, next),
      onSessionExpired: () => this.onExpired(session),
      recoverToken: () => this.readNewerStoredToken(session),
    });
    this.live.set(key, session);
    this.evictUnstored();
    return session.client;
  }

  /** A session that was verified before being stored now has a row:
   * from here on it is that row's session, and the row is brought up to
   * date if venya renewed the token while it was being written. */
  bind(connection: VenyaConnection, credentialId: string, storedToken: string): void {
    const session = this.live.get(sessionKey(connection));
    if (!session) return;
    for (const key of session.keys) this.live.delete(key);
    session.keys = new Set([storedKey(credentialId)]);
    session.credentialId = credentialId;
    session.storedDigest = digest(storedToken);
    session.history.add(session.storedDigest);
    this.live.set(storedKey(credentialId), session);
    if (digest(session.client.getAccessToken()) !== session.storedDigest) this.schedulePersist(session);
  }

  /** Drops any live session for this connection (operator disconnected
   * or replaced it). Not marked dead — the token itself may still be
   * valid; TRACE has simply been told to stop using it. */
  forget(connection: Pick<VenyaConnection, "credentialId"> & Partial<VenyaConnection>): void {
    const key = connection.credentialId ? storedKey(connection.credentialId) : connection.serverUrl && connection.accessToken ? sessionKey(connection as VenyaConnection) : undefined;
    const session = key ? this.live.get(key) : undefined;
    if (!session) return;
    for (const each of session.keys) this.live.delete(each);
  }

  /** Resolves once every pending token write has settled. */
  async flush(): Promise<void> {
    await Promise.all([...new Set(this.live.values())].map((session) => session.persisting));
  }

  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }

  private onRotated(session: LiveSession, connection: VenyaConnection, next: string): void {
    session.history.add(digest(next));
    if (!session.credentialId) {
      // Not stored yet: keep it findable by whoever is verifying it.
      const alias = sessionKey({ ...connection, accessToken: next });
      session.keys.add(alias);
      this.live.set(alias, session);
      return;
    }
    this.schedulePersist(session);
  }

  /** Writes the client's CURRENT token into the session's row. Always
   * the current one, never "the token from the rotation that scheduled
   * this" — so a write that failed earlier is repaired by any later one. */
  private schedulePersist(session: LiveSession): void {
    const credentialId = session.credentialId;
    if (!credentialId) return;
    session.dirty = true;
    session.persisting = session.persisting.then(async () => {
      let failure = "unknown error";
      for (const delayMs of this.retryDelaysMs()) {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        const token = session.client.getAccessToken();
        const tokenDigest = digest(token);
        if (session.storedDigest === tokenDigest) {
          session.dirty = false;
          return;
        }
        try {
          const rowExists = await this.credentials.updatePayloadField(credentialId, TOKEN_FIELD, token);
          if (!rowExists) {
            // The row is gone: venya was disconnected or reconnected.
            for (const key of session.keys) this.live.delete(key);
            session.dirty = false;
            return;
          }
          session.storedDigest = tokenDigest;
          session.dirty = false;
          return;
        } catch (error) {
          failure = error instanceof Error ? error.message : failure;
        }
      }
      // Still dirty: retried on the next renewal or the next use of this session.
      this.logger.error(
        `Could not save a renewed venya session token (${failure}). It will be retried; if TRACE restarts before that succeeds, venya will have to be reconnected.`,
      );
    });
  }

  /** Called before a session is declared over: does its row hold a
   * token this process never held? Then someone else renewed it. */
  private async readNewerStoredToken(session: LiveSession): Promise<string | undefined> {
    if (!session.credentialId) return undefined;
    const stored = await this.credentials.readPayloadField(session.credentialId, TOKEN_FIELD);
    if (typeof stored !== "string" || !stored) return undefined;
    const storedDigest = digest(stored);
    if (session.history.has(storedDigest)) return undefined;
    session.history.add(storedDigest);
    session.storedDigest = storedDigest;
    return stored;
  }

  private onExpired(session: LiveSession): void {
    for (const key of session.keys) {
      this.live.delete(key);
      this.dead.set(key, new Set(session.history));
    }
    while (this.dead.size > MAX_DEAD_SESSIONS) {
      const oldest = this.dead.keys().next().value;
      if (oldest === undefined) break;
      this.dead.delete(oldest);
    }
  }

  /** Sessions that never got stored (failed or abandoned connect
   * attempts) are bounded; a stored session is never evicted. */
  private evictUnstored(): void {
    const unstored = [...new Set(this.live.values())].filter((session) => !session.credentialId);
    for (const session of unstored.slice(0, Math.max(unstored.length - MAX_UNSTORED_SESSIONS, 0))) {
      for (const key of session.keys) this.live.delete(key);
    }
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function storedKey(credentialId: string): string {
  return `stored:${credentialId}`;
}

/** A stored session is its row. An unstored one is (core, CA, token) —
 * the CA is part of it because a client's transport is bound to its CA
 * when built, so correcting a wrong CA path must produce a new client.
 * Raw tokens are never used as keys. */
function sessionKey(connection: VenyaConnection): string {
  if (connection.credentialId) return storedKey(connection.credentialId);
  return `unstored:${digest(`${safeCanonical(connection.serverUrl)}\n${connection.caCertPath ?? ""}\n${connection.accessToken}`)}`;
}

function safeCanonical(serverUrl: string): string {
  try {
    return canonicalServerUrl(serverUrl);
  } catch {
    return serverUrl; // the client constructor reports the real problem
  }
}
