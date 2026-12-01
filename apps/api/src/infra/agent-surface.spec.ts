import "reflect-metadata";
import { RequestMethod } from "@nestjs/common";
import { AGENT_ROUTE } from "./auth/agent-route.decorator";
import { InfraModule } from "./infra.module";

/**
 * The complete list of state-changing routes an AI/MCP client can call.
 *
 * Anything not on it is refused by `TraceAccessGuard` before a
 * controller runs. This test walks every controller in the module graph
 * and fails if a route is opened to agents (or closed) without this
 * list being changed in the same commit — so the agent's write surface
 * is something that gets reviewed, not something that drifts.
 */
const EXPECTED_AGENT_ROUTES = [
  "POST   infra/environments/:environmentId/console/exec  [proposes]",
  "POST   infra/environments/:environmentId/console/exec-group  [proposes]",
  "POST   infra/environments/:environmentId/devices/:deviceId/actions  [proposes]",
  "PATCH  infra/environments/:environmentId/devices/:deviceId  [proposes]",
  "POST   infra/environments/:environmentId/devices/:deviceId/credential-enrollment-sessions  [proposes]",
  "POST   infra/environments/:environmentId/onboarding/configure  [proposes]",
  "POST   infra/environments/:environmentId/devices/:deviceId/check-health  [probes]",
  "POST   infra/environments/:environmentId/devices/:deviceId/diagnostics  [probes]",
  "POST   infra/environments/:environmentId/discovery/scan  [probes]",
  "POST   infra/environments/:environmentId/onboarding/:deviceId/verify  [probes]",
].sort();

type Constructor = new (...args: never[]) => unknown;

function controllersOf(module: unknown, seen = new Set<unknown>()): Constructor[] {
  if (!module || seen.has(module)) return [];
  seen.add(module);
  const target = (module as { module?: unknown }).module ?? module; // a dynamic module wraps its class
  const own = (Reflect.getMetadata("controllers", target as object) ?? []) as Constructor[];
  const imports = (Reflect.getMetadata("imports", target as object) ?? []) as unknown[];
  return [...own, ...imports.flatMap((imported) => controllersOf(typeof imported === "function" && !(imported as { prototype?: unknown }).prototype ? (imported as () => unknown)() : imported, seen))];
}

function join(...parts: string[]): string {
  return parts
    .flatMap((part) => part.split("/"))
    .filter(Boolean)
    .join("/");
}

describe("the agent's write surface", () => {
  const routes: { line: string; safe: boolean; agent?: string }[] = [];

  for (const controller of new Set(controllersOf(InfraModule))) {
    const base = String(Reflect.getMetadata("path", controller) ?? "");
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler = (controller.prototype as Record<string, unknown>)[name];
      if (typeof handler !== "function" || name === "constructor") continue;
      const method = Reflect.getMetadata("method", handler) as RequestMethod | undefined;
      if (method === undefined) continue;
      const path = String(Reflect.getMetadata("path", handler) ?? "");
      const verb = RequestMethod[method];
      routes.push({
        line: `${verb.padEnd(6)} ${join(base, path)}`,
        safe: method === RequestMethod.GET || method === RequestMethod.HEAD || method === RequestMethod.OPTIONS,
        agent: Reflect.getMetadata(AGENT_ROUTE, handler) as string | undefined,
      });
    }
  }

  it("found the routes (the walk itself works)", () => {
    expect(routes.length).toBeGreaterThan(40);
    expect(routes.some((route) => route.line.includes("console/exec"))).toBe(true);
  });

  it("is exactly the reviewed list — nothing else that changes state is open to an AI/MCP client", () => {
    const open = routes.filter((route) => !route.safe && route.agent).map((route) => `${route.line}  [${route.agent}]`).sort();
    expect(open).toEqual(EXPECTED_AGENT_ROUTES);
  });

  it("keeps the operations that must stay human-only off it", () => {
    const closed = routes.filter((route) => !route.safe && !route.agent).map((route) => route.line.replace(/\s+/g, " "));
    for (const mustBeHuman of [
      "POST infra/environments/:environmentId/credentials",
      "DELETE infra/environments/:environmentId/credentials/:credentialId",
      "POST infra/environments/:environmentId/devices",
      "DELETE infra/environments/:environmentId/devices/:deviceId",
      "POST infra/environments/:environmentId/console/runs/:runId/cancel",
      "POST infra/environments/:environmentId/ai/pending-actions/:pendingActionId/approve",
      "POST infra/environments/:environmentId/ai/pending-actions/:pendingActionId/reject",
      "POST infra/environments/:environmentId/venya/connect",
      "POST infra/environments/:environmentId/venya/sync",
      "DELETE infra/environments/:environmentId/venya/session",
      "POST infra/environments",
      "POST infra/ai/settings/api-key",
      "POST infra/environments/:environmentId/discovery/import",
    ]) {
      expect(closed).toContain(mustBeHuman);
    }
  });

  it("marks no read route: reads need no mark, and a mark on one would mean nothing", () => {
    expect(routes.filter((route) => route.safe && route.agent)).toEqual([]);
  });
});
