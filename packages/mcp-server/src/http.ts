import { readFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { rootCertificates } from "node:tls";

/**
 * A small `fetch` over Node's own http and https modules.
 *
 * Node's built-in `fetch` cannot be given a certificate authority after
 * the process has started, and a TRACE deployment usually has its own.
 * This one trusts the usual public authorities plus the one file the
 * connection names — nothing else, and never "anything": certificate
 * verification is always on.
 *
 * Failures keep the cause's `code` (ENOTFOUND, ECONNREFUSED,
 * SELF_SIGNED_CERT_IN_CHAIN, …) so they can be told apart; see
 * diagnose.ts.
 */
export interface HttpFetchOptions {
  /** A PEM file with the deployment's certificate authority, trusted in addition to the public ones. */
  caFile?: string;
  timeoutMs?: number;
}

export class TransportError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly url: string,
  ) {
    super(message);
    this.name = "TransportError";
  }
}

export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<FetchLikeResponse>;

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export function createHttpFetch(options: HttpFetchOptions = {}): FetchLike {
  // Read once: a missing or unreadable file is a configuration problem to report now, not on the first request.
  // Always stated: the authorities Node ships with, plus the one kept with this connection. Never whatever the
  // process happens to have been told to trust (NODE_EXTRA_CA_CERTS, the system store) — a terminal has those
  // and the application that later starts this bridge does not, so a connection made by leaning on them would
  // work once, in the terminal, and then fail where it is used.
  const ca = options.caFile ? [...rootCertificates, readFileSync(options.caFile, "utf8")] : [...rootCertificates];
  const timeoutMs = options.timeoutMs ?? 30_000;

  return (url, init = {}) =>
    new Promise<FetchLikeResponse>((resolve, reject) => {
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        reject(new TransportError(`"${url}" is not an address`, "ERR_INVALID_URL", url));
        return;
      }
      if (target.protocol !== "https:" && target.protocol !== "http:") {
        reject(new TransportError(`"${target.protocol}" is not a protocol TRACE is reached over`, "ERR_INVALID_URL", url));
        return;
      }
      const transport = target.protocol === "https:" ? https : http;
      const request = transport.request(
        target,
        { method: init.method ?? "GET", headers: init.headers, ...(target.protocol === "https:" && ca ? { ca } : {}), timeout: timeoutMs },
        (response) => {
          const chunks: Buffer[] = [];
          let received = 0;
          response.on("data", (chunk: Buffer) => {
            received += chunk.length;
            if (received > MAX_RESPONSE_BYTES) {
              request.destroy(new Error("The response is larger than this bridge accepts"));
              return;
            }
            chunks.push(chunk);
          });
          response.on("error", (error: NodeJS.ErrnoException) => reject(new TransportError(error.message, error.code, url)));
          response.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            const status = response.statusCode ?? 0;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              statusText: response.statusMessage ?? "",
              headers: {
                get: (name) => {
                  const value = response.headers[name.toLowerCase()];
                  return Array.isArray(value) ? value.join(", ") : (value ?? null);
                },
              },
              text: async () => body,
              json: async () => JSON.parse(body) as unknown,
            });
          });
        },
      );
      request.on("timeout", () => request.destroy(Object.assign(new Error(`No answer within ${Math.round(timeoutMs / 1000)} seconds`), { code: "ETIMEDOUT" })));
      request.on("error", (error: NodeJS.ErrnoException) => reject(new TransportError(error.message, error.code, url)));
      if (init.body !== undefined) request.write(init.body);
      request.end();
    });
}
