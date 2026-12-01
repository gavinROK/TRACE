import { BadRequestException, GoneException, NotFoundException } from "@nestjs/common";
import { hashClientToken } from "../auth/trace-access.guard";
import { McpConnectionsService, SETUP_CODE_TTL_MS, connectionState } from "./mcp-connections.service";

type Row = Record<string, unknown> & { id: string };

/** A table that behaves like the one the service uses: enough to prove single use and replacement. */
function world() {
  const rows: Row[] = [];
  const matches = (row: Row, where: Record<string, unknown>) => Object.entries(where).every(([key, value]) => row[key] === value);
  const prisma = {
    infraEnvironment: {
      count: jest.fn(async ({ where }: { where: { id: { in: string[] }; organizationId: string } }) => where.id.in.filter((id) => id.startsWith(where.organizationId)).length),
      findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id, name: `Environment ${id}` }))),
    },
    infraApiClient: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `c${rows.length + 1}`, revokedAt: null, expiresAt: null, enrolledAt: null, lastSeenAt: null, lastSeenVersion: null, lastUsedAt: null, createdAt: new Date(), ...data } as Row;
        rows.push(row);
        return row;
      }),
      findUnique: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const row = rows.find((candidate) => matches(candidate, where));
        return row ? { ...row, organization: { name: "Acme" } } : null;
      }),
      findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => rows.find((candidate) => matches(candidate, where)) ?? null),
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) => rows.filter((candidate) => matches(candidate, where))),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(rows.find((row) => row.id === where.id) as Row, data)),
      updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const found = rows.filter((row) => matches(row, where));
        for (const row of found) Object.assign(row, data);
        return { count: found.length };
      }),
    },
  };
  const audit = { record: jest.fn(async () => undefined) };
  const service = new McpConnectionsService(prisma as never, audit as never, { manifest: () => ({ version: "0.11.0" }) } as never);
  return { service, rows, audit };
}

const dto = (over: Record<string, unknown> = {}) => ({ name: "Claude Desktop on the laptop", clientType: "claude-desktop", environmentIds: ["acme-prod"], ...over }) as never;

describe("McpConnectionsService", () => {
  it("makes a connection read-only unless more is asked for, and answers with a setup code — never a token", async () => {
    const { service, rows } = world();
    const created = await service.create("acme", "user:1", dto());
    expect(created.connection).toMatchObject({ kind: "mcp", capabilities: ["read"], state: "waiting", lifetimeDays: 90 });
    expect(created.setupCode).toMatch(/^tsc_[A-Za-z0-9_-]{43}$/);
    expect(created.setupCodeExpiresAt.getTime() - Date.now()).toBeLessThanOrEqual(SETUP_CODE_TTL_MS);
    expect(JSON.stringify(created)).not.toMatch(/trace_[A-Za-z0-9_-]{20,}/);
    // Only a hash of the code is kept, and the token column holds the hash of bytes nobody was given.
    expect(JSON.stringify(rows)).not.toContain(created.setupCode);
    expect(rows[0].setupCodeHash).toBe(hashClientToken(created.setupCode));
  });

  it("refuses an environment the organization does not own", async () => {
    const { service } = world();
    await expect(service.create("acme", "user:1", dto({ environmentIds: ["acme-prod", "other-prod"] }))).rejects.toThrow(BadRequestException);
  });

  it("exchanges a setup code for the token once — the second attempt, a wrong code and a token in its place all get the same refusal", async () => {
    const { service, rows } = world();
    const { setupCode } = await service.create("acme", "user:1", dto());
    const enrolled = await service.enroll(setupCode, "0.11.0");
    expect(enrolled.token).toMatch(/^trace_[A-Za-z0-9_-]{43}$/);
    expect(enrolled.connection).toMatchObject({ name: "Claude Desktop on the laptop", organization: "Acme", capabilities: ["read"] });
    expect(enrolled.bridge.compatible).toBe(true);
    expect(rows[0]).toMatchObject({ setupCodeHash: null, tokenHash: hashClientToken(enrolled.token), lastSeenVersion: "0.11.0" });
    expect((rows[0].expiresAt as Date).getTime()).toBeGreaterThan(Date.now() + 89 * 24 * 60 * 60 * 1000);

    for (const attempt of [setupCode, "tsc_" + "A".repeat(43), enrolled.token]) await expect(service.enroll(attempt)).rejects.toThrow(GoneException);
  });

  it("refuses a setup code that has run out, and one for a connection that was revoked", async () => {
    const expired = world();
    const first = await expired.service.create("acme", "user:1", dto());
    expired.rows[0].setupCodeExpiresAt = new Date(Date.now() - 1);
    await expect(expired.service.enroll(first.setupCode)).rejects.toThrow(GoneException);

    const revoked = world();
    const second = await revoked.service.create("acme", "user:1", dto());
    revoked.rows[0].revokedAt = new Date();
    await expect(revoked.service.enroll(second.setupCode)).rejects.toThrow(GoneException);
  });

  it("replaces the token when a connection is connected again: the old one stops matching, and the lifetime starts over", async () => {
    const { service, rows, audit } = world();
    const { setupCode, connection } = await service.create("acme", "user:1", dto());
    const first = await service.enroll(setupCode);
    const again = await service.reissue("acme", "user:1", connection.id);
    // Until the new code is used, the connection keeps working as it was.
    expect(rows[0].tokenHash).toBe(hashClientToken(first.token));
    const second = await service.enroll(again.setupCode);
    expect(second.token).not.toBe(first.token);
    expect(rows[0].tokenHash).toBe(hashClientToken(second.token));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: "mcp.connection.rotate" }));
  });

  it("will not hand a new setup code to another organization, or for a revoked connection", async () => {
    const { service, rows } = world();
    const { connection } = await service.create("acme", "user:1", dto());
    await expect(service.reissue("other", "user:9", connection.id)).rejects.toThrow(NotFoundException);
    rows[0].revokedAt = new Date();
    await expect(service.reissue("acme", "user:1", connection.id)).rejects.toThrow(BadRequestException);
  });

  it("tells a connected program who it is and what it may reach — and nothing secret", async () => {
    const { service, rows } = world();
    const { setupCode, connection } = await service.create("acme", "user:1", dto({ capabilities: ["read", "propose"] }));
    const { token } = await service.enroll(setupCode);
    const answer = await service.handshake({ kind: "client", actor: `client:${connection.id}`, clientId: connection.id } as never, "0.11.0");
    expect(answer).toMatchObject({ identity: { kind: "client", name: "Claude Desktop on the laptop", organization: "Acme" }, scope: { capabilities: ["read", "propose"], readOnly: false }, bridge: { compatible: true } });
    expect(JSON.stringify(answer)).not.toContain(token);
    expect(JSON.stringify(answer)).not.toContain(String(rows[0].tokenHash));
    expect(rows[0].lastSeenAt).toBeInstanceOf(Date);
  });

  it("tells a program with an old bridge that the two do not go together", async () => {
    const { service } = world();
    const { setupCode, connection } = await service.create("acme", "user:1", dto());
    await service.enroll(setupCode);
    const answer = await service.handshake({ kind: "client", actor: `client:${connection.id}`, clientId: connection.id } as never, "0.9.0");
    expect(answer.bridge).toMatchObject({ compatible: false });
  });

  it("names the shared token for what it is", async () => {
    const { service } = world();
    const answer = (await service.handshake({ kind: "shared-token", actor: "claude-mcp" } as never)) as { scope: { environments: string }; notice: string };
    expect(answer.scope.environments).toBe("all");
    expect(answer.notice).toMatch(/belongs to nobody/);
  });
});

describe("connectionState", () => {
  const base = { kind: "mcp", revokedAt: null, expiresAt: null, enrolledAt: null, setupCodeExpiresAt: null };
  const soon = new Date(Date.now() + 60_000);
  const past = new Date(Date.now() - 60_000);

  it("says what a person needs to know about a connection, in one word", () => {
    expect(connectionState({ ...base, setupCodeExpiresAt: soon })).toBe("waiting");
    expect(connectionState({ ...base, setupCodeExpiresAt: past })).toBe("never-connected");
    expect(connectionState({ ...base, enrolledAt: past })).toBe("connected");
    expect(connectionState({ ...base, enrolledAt: past, expiresAt: past })).toBe("expired");
    expect(connectionState({ ...base, enrolledAt: past, revokedAt: past })).toBe("revoked");
  });
});
