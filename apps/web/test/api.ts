import { vi } from "vitest";

/** One request the interface made. */
export interface ApiCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

interface Reply {
  __reply: true;
  status: number;
  json: unknown;
  /** Set for an answer that is not JSON — a certificate, a page. */
  text?: string;
}

/** An answer in plain text rather than JSON. */
export function text(status: number, body: string): Reply {
  return { __reply: true, status, json: null, text: body };
}

/** An answer with a status other than 200. */
export function reply(status: number, json: unknown = {}): Reply {
  return { __reply: true, status, json };
}

type Answer = unknown | ((call: ApiCall) => unknown);

const unexpected: string[] = [];

/** What the interface asked for that no test answered, since the last time this was read. */
export function takeUnexpectedRequests(): string[] {
  return unexpected.splice(0, unexpected.length);
}

function isReply(value: unknown): value is Reply {
  return typeof value === "object" && value !== null && (value as { __reply?: unknown }).__reply === true;
}

/**
 * Stands in for the TRACE API. Routes are written the way a person
 * would say them — "GET /infra/auth/me" — and answer with JSON, with a
 * `reply(status, json)`, or with a function of the request.
 *
 * Every request must carry the session cookie (`credentials: "include"`);
 * one that does not is recorded as unexpected, which fails the test.
 */
export function fakeApi(routes: Record<string, Answer> = {}) {
  const table = new Map<string, Answer>(Object.entries(routes));
  const calls: ApiCall[] = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost:3000");
    const method = (init?.method ?? "GET").toUpperCase();
    const call: ApiCall = {
      method,
      path: url.pathname,
      query: url.searchParams,
      body: typeof init?.body === "string" && init.body.length > 0 ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const key = `${method} ${url.pathname}`;
    // TRACE's own API is always called with the session cookie. Other things a page fetches (the front end's
    // public certificate, say) are not the API and need none.
    if (url.pathname.startsWith("/infra/") && init?.credentials !== "include") unexpected.push(`${key} was sent without the session cookie`);
    if (!table.has(key)) {
      unexpected.push(key);
      return new Response(JSON.stringify({ message: `No test answer for ${key}` }), { status: 599 });
    }
    const answer = table.get(key);
    const produced = typeof answer === "function" ? (answer as (call: ApiCall) => unknown)(call) : answer;
    const { status, json, text: raw } = isReply(produced) ? produced : { status: 200, json: produced, text: undefined };
    if (status === 204) return new Response(null, { status });
    if (raw !== undefined) return new Response(raw, { status, headers: { "Content-Type": "text/plain" } });
    return new Response(JSON.stringify(json ?? null), { status, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);

  return {
    calls,
    /** Adds or replaces an answer. */
    on(route: string, answer: Answer) {
      table.set(route, answer);
    },
    /** Every request made to a route, in order. */
    sent(route: string): ApiCall[] {
      return calls.filter((call) => `${call.method} ${call.path}` === route);
    },
    /** Everything the interface sent, as one string — for asserting that something was never sent anywhere. */
    everythingSent(): string {
      return JSON.stringify(calls.map((call) => [call.method, call.path, call.query.toString(), call.body]));
    },
  };
}

export type FakeApi = ReturnType<typeof fakeApi>;
