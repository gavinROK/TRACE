import { readFileSync, statSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { URL } from "node:url";

/**
 * Thin HTTP client for venya's client-facing core API — the same layer
 * venya-cli and venya-mcp use. TRACE never touches venya's internal
 * server<->executor relay wire, and never sees secret plaintext: venya
 * resolves and injects secrets server-side and redacts command output
 * before returning it.
 *
 * Session model (read from venya's own source, not assumed):
 *  - Auth is `Authorization: Bearer <access_token>`, minted by a human
 *    FIDO2 ceremony (`venya login`). Access tokens live ~5 minutes.
 *  - On a 401 the client POSTs the *current* token to
 *    /api/v1/auth/refresh and gets a new one. venya ROTATES on refresh:
 *    the old token stops matching any session the moment the new one is
 *    issued. So (a) a refreshed token must be persisted by whoever owns
 *    the stored credential (`onTokenRotated`), and (b) two requests must
 *    never refresh concurrently with the same token — the loser's token
 *    is already dead. Refresh here is single-flight for that reason.
 *  - Refresh is gated only by venya's hard session cap (4h by default).
 *    Past it, refresh 401s and only a human re-authenticating with their
 *    security key can continue. TRACE can never mint or extend that
 *    authorization, and must not try.
 */

/** venya definitively rejected the session — a human must re-authenticate. */
export class VenyaSessionExpiredError extends Error {
  constructor(
    message = "venya session expired — re-authenticate with your security key (venya login), then reconnect venya in TRACE.",
  ) {
    super(message);
    this.name = "VenyaSessionExpiredError";
  }
}

/** venya answered with a non-2xx status that is not a session expiry. */
export class VenyaApiError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(`venya API error ${status}: ${detail}`);
    this.name = "VenyaApiError";
  }
}

/** venya's reply was larger than TRACE will hold in memory. The request
 * itself was delivered — whatever it asked for may have happened. */
export class VenyaResponseTooLargeError extends VenyaApiError {
  constructor(limitBytes: number) {
    super(502, `venya response exceeded ${limitBytes} bytes — refused`);
    this.name = "VenyaResponseTooLargeError";
  }
}

/** venya could not be reached at all (DNS, refused, TLS failure, reset). */
export class VenyaUnreachableError extends Error {
  constructor(detail: string) {
    super(`venya core unreachable: ${detail}`);
    this.name = "VenyaUnreachableError";
  }
}

/** TRACE stopped waiting. The command may still be running on the venya side. */
export class VenyaTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`venya request timed out after ${timeoutMs}ms`);
    this.name = "VenyaTimeoutError";
  }
}

/** The caller cancelled via AbortSignal. */
export class VenyaAbortedError extends Error {
  constructor() {
    super("venya request cancelled");
    this.name = "VenyaAbortedError";
  }
}

/** A connection setting is unusable (bad URL, plaintext to a non-local host, unreadable CA). */
export class VenyaConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VenyaConfigError";
  }
}

export interface VenyaHttpResponse {
  status: number;
  body: string;
}

export interface VenyaRequestOptions {
  /** Total deadline for this request (not an inactivity timer). */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Injectable transport so tests never open a socket. */
export interface VenyaHttpClient {
  request(
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: string,
    options?: VenyaRequestOptions,
  ): Promise<VenyaHttpResponse>;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** A bearer token must never cross the network in plaintext: https is
 * required, except for a loopback address (a local dev core). The URL
 * must also be nothing but a place — credentials, a query string or a
 * fragment in it would be stored, shown in status, and written to the
 * audit log, and a query string silently rewrites every request path. */
export function assertSafeServerUrl(serverUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new VenyaConfigError("venya server URL is not a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new VenyaConfigError("venya server URL must not contain a username or password");
  }
  if (parsed.search || parsed.hash) {
    throw new VenyaConfigError("venya server URL must not contain a query string or a fragment");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(host)) return parsed;
  throw new VenyaConfigError(
    "venya server URL must use https:// (plain http:// is only accepted for localhost) — the session token is sent on every request.",
  );
}

/** One spelling per core: scheme and host lower-cased, default port
 * dropped, no trailing slash — so the same core is never two sessions. */
export function canonicalServerUrl(serverUrl: string): string {
  const parsed = assertSafeServerUrl(serverUrl);
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

const USABLE_TOKEN = /^[\x21-\x7e]{1,4096}$/;

function isUsableToken(token: unknown): token is string {
  return typeof token === "string" && USABLE_TOKEN.test(token);
}

/** A token with whitespace or control characters cannot be sent as a
 * header at all; say so plainly instead of failing later as "unreachable". */
export function assertUsableToken(token: unknown): asserts token is string {
  if (!isUsableToken(token)) {
    throw new VenyaConfigError(
      "the venya access token is empty or contains characters that cannot be sent — copy it again, or run `venya login` and connect with this machine's session.",
    );
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** Upper bound on one venya response held in memory. Command output is
 * the only thing that gets large; past this, the run is reported as an
 * error instead of TRACE buffering without limit. */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_CA_FILE_BYTES = 1024 * 1024;
/** setTimeout fires immediately above this. */
const MAX_TIMER_MS = 2_147_483_647;
const REFRESH_TIMEOUT_MS = 15_000;
const MAX_DETAIL_CHARS = 500;
const REMEMBERED_TOKENS = 32;

function clampTimeout(timeoutMs: number): number {
  return Math.min(Math.max(Math.floor(timeoutMs), 1), MAX_TIMER_MS);
}

/** Default transport: node:http(s), verifying TLS against the venya CA
 * when one is supplied. No silent downgrade and no "skip verification"
 * switch — a core with a private CA needs that CA's certificate.
 * Redirects are never followed: the bearer token goes to the configured
 * host and nowhere else. */
export class NodeVenyaHttpClient implements VenyaHttpClient {
  private readonly ca?: Buffer;

  constructor(
    caCertPath?: string,
    private readonly maxResponseBytes = MAX_RESPONSE_BYTES,
  ) {
    if (caCertPath) {
      try {
        // A certificate is a small regular file. Anything else (a named
        // pipe, a device) would block or balloon this process.
        const info = statSync(caCertPath);
        if (!info.isFile() || info.size > MAX_CA_FILE_BYTES) throw new Error("not a certificate file");
        this.ca = readFileSync(caCertPath);
      } catch {
        throw new VenyaConfigError(`venya CA certificate is not readable at ${caCertPath}`);
      }
    }
  }

  request(
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: string,
    options: VenyaRequestOptions = {},
  ): Promise<VenyaHttpResponse> {
    return new Promise<VenyaHttpResponse>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new VenyaAbortedError());
        return;
      }
      const target = new URL(url);
      const secure = target.protocol === "https:";
      const timeoutMs = clampTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

      const requestOptions: https.RequestOptions = {
        method,
        hostname: target.hostname.replace(/^\[|\]$/g, ""),
        port: target.port || (secure ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        headers: body !== undefined ? { ...headers, "Content-Length": Buffer.byteLength(body) } : headers,
        ...(secure && this.ca ? { ca: this.ca } : {}),
      };

      // Exactly one outcome, whichever of response / error / deadline /
      // cancel / dropped connection happens first.
      let settled = false;
      const settle = (outcome: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        outcome();
      };
      const fail = (error: Error): void => {
        settle(() => reject(error));
        req.destroy();
      };

      const onResponse = (res: http.IncomingMessage) => {
        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > this.maxResponseBytes) {
            fail(new VenyaResponseTooLargeError(this.maxResponseBytes));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => settle(() => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") })));
        res.on("error", (err) => fail(err));
        // The connection went away after the headers but before the body
        // finished: without this the promise would wait out the deadline.
        res.on("close", () => {
          if (!res.complete) fail(new Error("connection closed before venya finished responding"));
        });
      };
      const req = secure ? https.request(requestOptions, onResponse) : http.request(requestOptions, onResponse);

      const timer = setTimeout(() => fail(new VenyaTimeoutError(timeoutMs)), timeoutMs);
      const onAbort = (): void => fail(new VenyaAbortedError());
      options.signal?.addEventListener("abort", onAbort, { once: true });

      req.on("error", (err) => settle(() => reject(err)));
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
}

export interface VenyaClientOptions {
  serverUrl: string;
  accessToken: string;
  /** Override the transport (tests). Defaults to NodeVenyaHttpClient. */
  http?: VenyaHttpClient;
  /** CA bundle path for the default transport. */
  caCertPath?: string;
  /** venya rotated the token: `next` is live, `previous` is now dead.
   * Whoever owns the stored credential must persist `next`. */
  onTokenRotated?: (next: string, previous: string) => void;
  /** venya definitively refused to renew the session. */
  onSessionExpired?: () => void;
  /** Asked once, when venya refuses to renew: does whoever stores this
   * session hold a newer token than `deadToken` — because another holder
   * of the same stored session renewed it and saved the result? */
  recoverToken?: (deadToken: string) => Promise<string | undefined>;
}

export interface VenyaListOptions extends VenyaRequestOptions {
  /** Accept a list fetched at most this long ago, and share one
   * in-flight fetch with other callers that also accept a cached list.
   * Unset or 0 asks venya every time. */
  maxAgeMs?: number;
}

export interface VenyaExecutorInfo {
  id: string;
  hostname: string;
  online: boolean;
  last_heartbeat: string | null;
  /** "active" | "inactive" | "revoked" */
  status: string;
  version?: string | null;
}

/** Secret METADATA only — venya never returns a secret's value to anyone. */
export interface VenyaSecretInfo {
  id: number;
  key: string;
  purpose?: string;
  username?: string;
  executor?: string;
}

export interface VenyaExecuteResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  /** How many secret occurrences venya redacted from the output. */
  masked_count: number;
}

const SESSION_LOST_MESSAGE =
  "venya session lost while it was being renewed (venya issued a new token but the reply never reached TRACE) — re-authenticate with your security key (venya login), then reconnect venya in TRACE.";

export class VenyaClient {
  private accessToken: string;
  private readonly http: VenyaHttpClient;
  private readonly baseUrl: string;
  private refreshInFlight?: Promise<boolean>;
  private expired = false;
  private expiredMessage?: string;
  /** A renewal was sent and its outcome is unknown: venya may have
   * rotated the token without TRACE ever seeing the new one. */
  private refreshInDoubt = false;
  /** Tokens this client has held — to recognise a stale one offered
   * back to it, and to keep any of them out of an error message. */
  private readonly heldTokens: string[] = [];
  private executorsCache?: { at: number; value: VenyaExecutorInfo[] };
  private executorsInFlight?: Promise<VenyaExecutorInfo[]>;

  constructor(private readonly opts: VenyaClientOptions) {
    this.baseUrl = canonicalServerUrl(opts.serverUrl);
    assertUsableToken(opts.accessToken);
    this.accessToken = opts.accessToken;
    this.remember(opts.accessToken);
    this.http = opts.http ?? new NodeVenyaHttpClient(opts.caCertPath);
  }

  /** The token currently believed live (it changes on every refresh). */
  getAccessToken(): string {
    return this.accessToken;
  }

  getServerUrl(): string {
    return this.baseUrl;
  }

  /** Has this client ever held `token`? (A token it held before the
   * current one is older, never newer.) */
  hasHeld(token: string): boolean {
    return this.heldTokens.includes(token);
  }

  /** Switch to a token for the same session that was obtained elsewhere
   * — another process renewed the session and stored the result. */
  adoptToken(token: string): void {
    assertUsableToken(token);
    if (token === this.accessToken) return;
    this.accessToken = token;
    this.remember(token);
    this.refreshInDoubt = false;
  }

  /** GET /api/v1/executors */
  async listExecutors(options: VenyaListOptions = {}): Promise<VenyaExecutorInfo[]> {
    const maxAgeMs = options.maxAgeMs ?? 0;
    if (maxAgeMs <= 0) return this.fetchExecutors({ timeoutMs: options.timeoutMs, signal: options.signal });

    if (this.executorsCache && Date.now() - this.executorsCache.at <= maxAgeMs) return this.executorsCache.value;
    if (!this.executorsInFlight) {
      // Shared between callers, so it must not die with one caller's AbortSignal.
      const shared = this.fetchExecutors({ timeoutMs: options.timeoutMs }).finally(() => {
        if (this.executorsInFlight === shared) this.executorsInFlight = undefined;
      });
      this.executorsInFlight = shared;
    }
    return this.executorsInFlight;
  }

  private async fetchExecutors(options: VenyaRequestOptions): Promise<VenyaExecutorInfo[]> {
    const res = (await this.requestJson("GET", "/api/v1/executors", undefined, options)) as { executors?: unknown } | null;
    if (typeof res !== "object" || res === null || !Array.isArray(res.executors)) {
      // A 200 that isn't an executor list means this isn't a venya core
      // (a mistyped host answering with some other JSON, say).
      throw new VenyaApiError(502, "the server did not answer like a venya core (no executor list in its reply)");
    }
    const value = res.executors
      .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null && typeof (e as { id?: unknown }).id === "string")
      .map((e) => ({
        id: e.id as string,
        hostname: typeof e.hostname === "string" ? e.hostname : (e.id as string),
        online: e.online === true,
        last_heartbeat: typeof e.last_heartbeat === "string" ? e.last_heartbeat : null,
        status: typeof e.status === "string" ? e.status : "unknown",
        version: typeof e.version === "string" ? e.version : null,
      }));
    this.executorsCache = { at: Date.now(), value };
    return value;
  }

  /** GET /api/v1/secrets — metadata only (key, id, purpose/username/executor hints). */
  async listSecrets(options?: VenyaRequestOptions): Promise<VenyaSecretInfo[]> {
    const res = (await this.requestJson("GET", "/api/v1/secrets", undefined, options)) as { secrets?: unknown } | null;
    if (typeof res !== "object" || res === null || !Array.isArray(res.secrets)) return [];
    return res.secrets
      .filter((s): s is Record<string, unknown> => typeof s === "object" && s !== null && typeof (s as { key?: unknown }).key === "string")
      .map((s) => {
        const meta = (typeof s.metadata === "object" && s.metadata !== null ? s.metadata : {}) as Record<string, unknown>;
        return {
          id: typeof s.id === "number" ? s.id : Number(s.id),
          key: s.key as string,
          ...(typeof meta.purpose === "string" ? { purpose: meta.purpose } : {}),
          ...(typeof meta.username === "string" ? { username: meta.username } : {}),
          ...(typeof meta.executor === "string" ? { executor: meta.executor } : {}),
        };
      });
  }

  /** POST /api/v1/executors/sessions — venya resolves, wraps, and stores
   * the named secrets server-side; TRACE only ever names them. */
  async createSession(executorId: string, secretKeys: string[] = [], options?: VenyaRequestOptions): Promise<string> {
    const body: Record<string, unknown> = { executor_id: executorId };
    if (secretKeys.length > 0) body.secret_keys = secretKeys;
    const res = (await this.requestJson("POST", "/api/v1/executors/sessions", body, options)) as { session_id?: unknown } | null;
    if (typeof res !== "object" || res === null || typeof res.session_id !== "string" || !res.session_id) {
      throw new VenyaApiError(502, "venya session response is missing session_id");
    }
    return res.session_id;
  }

  /** POST /api/v1/executors/{id}/execute */
  async execute(executorId: string, sessionId: string, command: string, options?: VenyaRequestOptions): Promise<VenyaExecuteResult> {
    const res = ((await this.requestJson(
      "POST",
      `/api/v1/executors/${encodeURIComponent(executorId)}/execute`,
      { session_id: sessionId, command },
      options,
    )) ?? {}) as Partial<Record<keyof VenyaExecuteResult, unknown>>;
    return {
      exit_code: typeof res.exit_code === "number" ? res.exit_code : -1,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
      stderr: typeof res.stderr === "string" ? res.stderr : "",
      masked_count: typeof res.masked_count === "number" ? res.masked_count : 0,
    };
  }

  /** venya's two-step run (create an execution session, then execute)
   * under one overall deadline. */
  async runCommand(
    executorId: string,
    command: string,
    secretKeys: string[] = [],
    options: VenyaRequestOptions = {},
  ): Promise<VenyaExecuteResult> {
    const startedAt = Date.now();
    const sessionId = await this.createSession(executorId, secretKeys, options);
    const remaining = options.timeoutMs === undefined ? undefined : Math.max(options.timeoutMs - (Date.now() - startedAt), 1);
    return this.execute(executorId, sessionId, command, { ...options, timeoutMs: remaining });
  }

  /** One request, including any session renewal it needs, inside one
   * deadline — the caller's `timeoutMs` is a total, not a per-step budget. */
  private async requestJson(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    options: VenyaRequestOptions = {},
  ): Promise<unknown> {
    if (this.expired) throw new VenyaSessionExpiredError(this.expiredMessage);

    const budgetMs = clampTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const deadlineAt = Date.now() + budgetMs;
    const remaining = (): VenyaRequestOptions => {
      const left = deadlineAt - Date.now();
      if (left <= 0) throw new VenyaTimeoutError(budgetMs);
      return { timeoutMs: left, signal: options.signal };
    };

    const sentWith = this.accessToken;
    let res = await this.send(method, path, body, remaining(), sentWith);

    if (res.status === 401) {
      // If another request already rotated the token while this one was
      // in flight, just retry with the new one — refreshing again with
      // the superseded token would fail and falsely look like expiry.
      if (this.accessToken === sentWith) {
        const renewed = await this.withinDeadline(this.refreshOnce(), remaining(), budgetMs);
        if (!renewed && !(await this.recover(sentWith))) throw this.markExpired();
      }
      res = await this.send(method, path, body, remaining(), this.accessToken);
      if (res.status === 401) throw this.markExpired();
    }

    // Anything that isn't a plain success is an error — including a
    // redirect, which is never followed (see NodeVenyaHttpClient).
    if (res.status < 200 || res.status >= 300) {
      throw new VenyaApiError(res.status, this.scrub(extractDetail(res.body) || `unexpected HTTP ${res.status} from venya`));
    }
    try {
      return JSON.parse(res.body) as unknown;
    } catch {
      throw new VenyaApiError(502, "venya returned a non-JSON response");
    }
  }

  private async send(
    method: string,
    path: string,
    body: Record<string, unknown> | undefined,
    options: VenyaRequestOptions,
    token: string,
  ): Promise<VenyaHttpResponse> {
    try {
      return await this.http.request(
        method,
        `${this.baseUrl}${path}`,
        headersFor(token),
        body !== undefined ? JSON.stringify(body) : undefined,
        options,
      );
    } catch (err) {
      if (err instanceof VenyaTimeoutError || err instanceof VenyaAbortedError || err instanceof VenyaApiError) throw err;
      throw new VenyaUnreachableError(this.scrub(describeFailure(err, "request failed")));
    }
  }

  /** Waits for shared work (a renewal other requests are also waiting
   * on) without letting it outlive this caller's deadline or cancel. */
  private withinDeadline<T>(work: Promise<T>, options: VenyaRequestOptions, budgetMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (outcome: () => void): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        outcome();
      };
      const onAbort = (): void => finish(() => reject(new VenyaAbortedError()));
      const timer = setTimeout(() => finish(() => reject(new VenyaTimeoutError(budgetMs))), clampTimeout(options.timeoutMs ?? budgetMs));
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      work.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  }

  /** Single-flight: every request that hits a 401 with the same token
   * awaits one shared refresh instead of racing its own. */
  private refreshOnce(): Promise<boolean> {
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.refresh().finally(() => {
        this.refreshInFlight = undefined;
      });
    }
    return this.refreshInFlight;
  }

  /** true = rotated; false = venya definitively refused (session over).
   * A transport failure or a non-401 error is thrown instead — neither
   * proves the session is dead, so neither may mark it expired. */
  private async refresh(): Promise<boolean> {
    const previous = this.accessToken;
    let res: VenyaHttpResponse;
    try {
      res = await this.http.request("POST", `${this.baseUrl}/api/v1/auth/refresh`, headersFor(previous), undefined, { timeoutMs: REFRESH_TIMEOUT_MS });
    } catch (err) {
      // The request may have reached venya: if it did, the token has
      // been rotated and the new one is gone with the lost reply.
      this.refreshInDoubt = true;
      if (err instanceof VenyaTimeoutError || err instanceof VenyaAbortedError || err instanceof VenyaApiError) throw err;
      throw new VenyaUnreachableError(this.scrub(describeFailure(err, "refresh failed")));
    }
    if (res.status === 401) return false;
    // A renewal reply can carry a token, so its body never goes into an
    // error message — only the status does.
    if (res.status < 200 || res.status >= 300) throw new VenyaApiError(res.status, "venya could not renew the session");

    let next: unknown;
    try {
      next = (JSON.parse(res.body) as { access_token?: unknown } | null)?.access_token;
    } catch {
      throw new VenyaApiError(502, "venya's session-renewal reply was not JSON");
    }
    if (!isUsableToken(next)) throw new VenyaApiError(502, "venya's session-renewal reply carried no usable access token");

    this.accessToken = next;
    this.remember(next);
    this.refreshInDoubt = false;
    this.opts.onTokenRotated?.(next, previous);
    return true;
  }

  /** venya refused to renew `deadToken`. Before calling the session
   * over, ask whoever stores it whether a newer token exists. */
  private async recover(deadToken: string): Promise<boolean> {
    if (!this.opts.recoverToken) return false;
    let candidate: string | undefined;
    try {
      candidate = await this.opts.recoverToken(deadToken);
    } catch {
      return false;
    }
    if (!isUsableToken(candidate) || this.hasHeld(candidate)) return false;
    this.accessToken = candidate;
    this.remember(candidate);
    this.refreshInDoubt = false;
    return true;
  }

  private markExpired(): VenyaSessionExpiredError {
    if (!this.expired) {
      this.expired = true;
      this.expiredMessage = this.refreshInDoubt ? SESSION_LOST_MESSAGE : undefined;
      this.executorsCache = undefined;
      this.opts.onSessionExpired?.();
    }
    return new VenyaSessionExpiredError(this.expiredMessage);
  }

  private remember(token: string): void {
    if (this.heldTokens.includes(token)) return;
    this.heldTokens.push(token);
    if (this.heldTokens.length > REMEMBERED_TOKENS) this.heldTokens.shift();
  }

  /** Belt and braces: no error message leaves this class containing a
   * token it has held, whatever venya or the network stack put in it. */
  private scrub(text: string): string {
    let clean = text;
    for (const token of this.heldTokens) {
      if (token.length >= 8) clean = clean.split(token).join("[venya token]");
    }
    return clean;
  }
}

function headersFor(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

/** Why a request never got an answer, in words an operator can act on.
 * Reads the fields rather than testing `instanceof Error`: some of
 * Node's own failures carry an empty message and only a code (a refused
 * connection to a dual-stack "localhost" is an AggregateError). */
function describeFailure(err: unknown, fallback: string): string {
  const { message, code } = (typeof err === "object" && err !== null ? err : {}) as { message?: unknown; code?: unknown };
  if (typeof message === "string" && message.trim()) return message;
  if (typeof code === "string" && code) return code;
  return fallback;
}

function extractDetail(body: string): string {
  try {
    const parsed = JSON.parse(body) as { detail?: unknown };
    if (parsed && parsed.detail !== undefined) {
      if (typeof parsed.detail === "string") return parsed.detail.slice(0, MAX_DETAIL_CHARS);
      const validation = describeValidationErrors(parsed.detail);
      return (validation ?? JSON.stringify(parsed.detail)).slice(0, MAX_DETAIL_CHARS);
    }
  } catch {
    /* not JSON — fall through to the raw body */
  }
  return body.slice(0, MAX_DETAIL_CHARS);
}

/** venya answers a malformed request with a list of `{loc, msg, input}`
 * entries. Report where and what — and leave `input` out: it echoes the
 * request back, which is noise at best. */
function describeValidationErrors(detail: unknown): string | undefined {
  if (!Array.isArray(detail) || detail.length === 0) return undefined;
  const parts: string[] = [];
  for (const entry of detail) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const { loc, msg } = entry as { loc?: unknown; msg?: unknown };
    if (typeof msg !== "string") return undefined;
    const where = Array.isArray(loc) ? loc.filter((part) => part !== "body").join(".") : "";
    parts.push(where ? `${where}: ${msg}` : msg);
  }
  return `invalid request — ${parts.join("; ")}`;
}
