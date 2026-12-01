import { BadRequestException, ConflictException } from "@nestjs/common";
import { allDescriptors, descriptorFor, payloadFromAnswer } from "./capability-descriptors";
import { classifyFailure, describeHostKey, identify, SapService } from "./sap.service";

const HOST_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const OTHER_KEY = "AAAAC3NzaC1lZDI1NTE5AAAAIHRoaXMgaXMgYSBkaWZmZXJlbnQgaG9zdCBrZXkgZm9yIHRlc3Q";

function device(over: Record<string, unknown> = {}) {
  return {
    id: "d1", environmentId: "env1", name: "web-1", category: "PHYSICAL_SERVER", manufacturer: null, operatingSystem: null,
    ipAddresses: ["10.0.0.5"], macAddresses: [], managementPort: null, managementProtocols: ["SSH"], enrollmentStatus: "DISCOVERED",
    discoverySource: "manual", probeEvidence: null, probedAt: null, ...over,
  };
}

function route(over: Record<string, unknown> = {}) {
  return {
    id: "rt1", deviceId: "d1", protocol: "SSH", provider: "DIRECT", endpoint: "10.0.0.5", port: null, credential: null,
    hostKeyFingerprint: null, hostIdentity: "unknown", state: "needs-credential", lastContactOk: null, lastFailureReason: null, ...over,
  };
}

function build(options: { device?: Record<string, unknown>; routes?: Record<string, unknown>[] } = {}) {
  let current = device(options.device);
  let routes = options.routes ?? [route()];
  const prisma = {
    infraDevice: {
      findFirst: jest.fn(async () => current),
      findMany: jest.fn(async () => [current]),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => (current = { ...current, ...data })),
    },
    infraCredential: { findMany: jest.fn(async () => [] as unknown[]) },
    infraAccessRoute: { findUnique: jest.fn(async () => ({ hostKeyFingerprint: routes[0]?.hostKeyFingerprint ?? null })) },
  };
  const routesService = {
    listForDevice: jest.fn(async () => routes),
    routeFor: jest.fn(async () => routes[0]),
    acceptSeenIdentity: jest.fn(async (_id: string, fingerprint: string, _actor: string) => {
      routes = routes.map((r, i) => (i === 0 ? { ...r, hostKeyFingerprint: fingerprint, hostIdentity: "accepted" } : r));
      return true;
    }),
    explainWithheld: jest.fn(async () => undefined),
  };
  const sshConnector = { probeIdentity: jest.fn(async () => ({ kind: "ssh-host-key", fingerprint: HOST_KEY })) };
  const connectorRegistry = { get: jest.fn((protocol: string) => (["SSH", "PROXMOX_API", "SNMP_V3", "VENYA_AGENT"].includes(protocol) ? (protocol === "SSH" ? sshConnector : {}) : undefined)) };
  const credentials = { create: jest.fn(async () => ({ id: "cred-new" })), remove: jest.fn(async () => undefined) };
  const polling = { pollDevice: jest.fn(async () => ({ onlineState: "ONLINE" }) as Record<string, unknown>) };
  const discoveryScan = { assertAuthorizedTarget: jest.fn(async () => undefined), probeManagementPorts: jest.fn(async () => [] as unknown[]) };
  const devices = {
    update: jest.fn(async (_env: string, _id: string, _actor: string, dto: Record<string, unknown>) => (current = { ...current, ...dto })),
    markEnrolled: jest.fn(async () => (current = { ...current, enrollmentStatus: "ENROLLED" })),
  };
  const auditLog = { record: jest.fn(async (_entry: unknown) => undefined) };
  /** What looking at the device from outside finds answering. */
  let answering: number[] = [];
  const identity = {
    identify: jest.fn(async () => ({ evidence: answering.map((port) => ({ source: "port", kind: "open", value: String(port) })) })),
    readFacts: jest.fn(async () => ({ read: false, view: {} })),
    learnNeighbors: jest.fn(async () => ({ read: false, learned: 0 })),
    view: jest.fn(async () => ({})),
  };
  const service = new SapService(prisma as never, routesService as never, connectorRegistry as never, credentials as never, polling as never, discoveryScan as never, devices as never, auditLog as never, identity as never);
  return { service, prisma, routesService, sshConnector, credentials, polling, discoveryScan, devices, auditLog, identity, setAnswering: (ports: number[]) => (answering = ports), setRoutes: (next: Record<string, unknown>[]) => (routes = next), audited: () => JSON.stringify(auditLog.record.mock.calls) };
}

describe("SAP: where a device stands, computed from state alone", () => {
  it("no address: asks for one, and contacts nothing", async () => {
    const t = build({ device: { ipAddresses: [] } });
    await expect(t.service.next("env1", "d1")).resolves.toMatchObject({ stage: "discovery", status: "needs-input", action: { id: "set-address" } });
    expect(t.routesService.listForDevice).not.toHaveBeenCalled();
  });

  it("no known way to manage it and never looked: offers to look, says what looking does, and reading the step touches no network", async () => {
    const t = build({ device: { managementProtocols: [] } });
    const step = await t.service.next("env1", "d1");
    expect(step).toMatchObject({ stage: "capabilities", status: "needs-action", action: { id: "probe" } });
    expect(step.summary).toMatch(/nothing is sent and no sign-in is attempted/);
    expect(t.discoveryScan.probeManagementPorts).not.toHaveBeenCalled();
  });

  it("looked and nothing answered: asks how it is managed, offering only protocols TRACE can speak and a person enrolls", async () => {
    const t = build({ device: { managementProtocols: [], probedAt: new Date(), probeEvidence: { ports: [{ port: 22, open: false, protocolHint: "SSH" }] } } });
    const step = await t.service.next("env1", "d1");
    expect(step).toMatchObject({ status: "needs-input", prompt: { kind: "protocol" } });
    expect(step.prompt?.protocols?.map((p) => p.protocol)).toEqual(["SSH", "PROXMOX_API", "SNMP_V3"]);
  });

  it("only something TRACE cannot speak answered: says so instead of pretending", async () => {
    const t = build({ device: { managementProtocols: ["WINDOWS_WINRM"], probedAt: new Date(), probeEvidence: { ports: [{ port: 5985, open: true, protocolHint: "WINDOWS_WINRM" }] } } });
    const step = await t.service.next("env1", "d1");
    expect(step.summary).toMatch(/Port 5985 answers.*no connector for that yet/);
    expect(step.identification).toMatchObject({ likely: "Windows machine", basis: "inferred" });
  });

  it("nothing to sign in with: asks for one protocol's credential, and for SSH requires the host's identity to be seen first", async () => {
    const t = build();
    const step = await t.service.next("env1", "d1");
    expect(step).toMatchObject({ stage: "enrollment", status: "needs-input", prompt: { kind: "credential", protocol: "SSH", endpoint: "10.0.0.5:22", routeId: "rt1", hostIdentity: { kind: "ssh-host-key", recorded: null, mustBeSeenFirst: true } } });
    expect(step.prompt?.methods?.map((method) => method.id)).toEqual(["private-key", "password"]);
  });

  it("offers stored credentials the route could use — never another device's — and uses none by itself", async () => {
    const t = build({ routes: [route({ state: "credential-withheld" })] });
    t.prisma.infraCredential.findMany.mockResolvedValue([{ id: "shared", label: "fleet key", deviceId: null }]);
    const step = await t.service.next("env1", "d1");
    expect(step.prompt?.reuse).toEqual([{ credentialId: "shared", label: "fleet key", scope: "environment" }]);
    expect((t.prisma.infraCredential.findMany.mock.calls as unknown[][])[0][0]).toMatchObject({ where: { environmentId: "env1", protocol: "SSH", OR: [{ deviceId: "d1" }, { deviceId: null }] } });
    expect(t.polling.pollDevice).not.toHaveBeenCalled();
  });

  it("a host that answered with a different identity blocks everything and is never offered as something to accept", async () => {
    const t = build({ routes: [route({ state: "identity-changed", credential: { id: "c", label: "key" }, hostKeyFingerprint: HOST_KEY })] });
    const step = await t.service.next("env1", "d1");
    expect(step).toMatchObject({ stage: "identity", status: "blocked", action: { id: "open-route", routeId: "rt1" } });
    expect(step.prompt).toBeUndefined();
    expect(step.summary).toMatch(/refused it and presented nothing/);
  });

  it.each([
    ["trust-expired", { stage: "enrollment", status: "needs-action", action: { id: "open-route" } }],
    ["untested", { stage: "authentication", status: "needs-action", action: { id: "verify" } }],
  ])("route %s", async (state, expected) => {
    const t = build({ routes: [route({ state, credential: { id: "c", label: "key" } })] });
    await expect(t.service.next("env1", "d1")).resolves.toMatchObject(expected);
  });

  it("a credential but no accepted identity (a reset, or a stored credential assigned): asks a person to look and accept — and offers no form", async () => {
    const t = build({ routes: [route({ state: "needs-identity", credential: { id: "c", label: "fleet key" } })] });

    const step = await t.service.next("env1", "d1");

    expect(step).toMatchObject({ stage: "identity", status: "needs-input", prompt: { kind: "identity", routeId: "rt1", endpoint: "10.0.0.5:22", protocol: "SSH" } });
    expect(step.prompt?.methods).toBeUndefined();
    expect(step.summary).toMatch(/until then nothing is presented/);
    expect(t.polling.pollDevice).not.toHaveBeenCalled();
  });

  it("a refused credential asks for another; an unreachable host is not asked about", async () => {
    const refused = build({ routes: [route({ state: "failing", credential: { id: "c", label: "old key" }, lastContactOk: false, lastFailureReason: "SSH connection failed: All configured authentication methods failed" })] });
    const down = build({ routes: [route({ state: "failing", credential: { id: "c", label: "old key" }, lastContactOk: false, lastFailureReason: "SSH connection failed: connect ECONNREFUSED 10.0.0.5:22" })] });
    await expect(refused.service.next("env1", "d1")).resolves.toMatchObject({ status: "needs-input", prompt: { kind: "credential" }, summary: expect.stringContaining('refused the credential "old key"') });
    const step = await down.service.next("env1", "d1");
    expect(step).toMatchObject({ status: "blocked", action: { id: "verify", label: "Try again" } });
    expect(step.prompt).toBeUndefined();
  });

  it("a provider-managed protocol asks for nothing per device", async () => {
    const t = build({ device: { managementProtocols: ["VENYA_AGENT"] }, routes: [route({ protocol: "VENYA_AGENT", provider: "VENYA", endpoint: "exec-1" })] });
    const step = await t.service.next("env1", "d1");
    expect(step).toMatchObject({ status: "blocked", summary: expect.stringContaining("connect this environment to venya") });
    expect(step.prompt).toBeUndefined();
  });

  it("managed: says over what, and notes an identity nobody has checked", async () => {
    const t = build({ device: { enrollmentStatus: "ENROLLED" }, routes: [route({ state: "ready", hostKeyFingerprint: HOST_KEY, hostIdentity: "trusted-on-first-use", credential: { id: "c", label: "key" } })] });
    const step = await t.service.next("env1", "d1");
    expect(step).toMatchObject({ stage: "managed", status: "ready", summary: "TRACE manages web-1 over SSH (10.0.0.5:22)." });
    expect(step.notes).toEqual([expect.stringContaining("has not been checked against the host itself")]);
    expect(step.identification).toMatchObject({ basis: "observed" });
  });

  it("lists what needs someone, most pressing first, and leaves out what is fine", async () => {
    const t = build();
    t.prisma.infraDevice.findMany.mockResolvedValue([device({ id: "a", name: "alpha" }), device({ id: "b", name: "bravo" }), device({ id: "c", name: "charlie", enrollmentStatus: "ENROLLED" }), device({ id: "d", name: "delta" })] as never);
    const byDevice: Record<string, Record<string, unknown>> = {
      a: route({ state: "untested", credential: { id: "c", label: "k" } }),
      b: route({ state: "identity-changed", credential: { id: "c", label: "k" } }),
      c: route({ state: "ready", credential: { id: "c", label: "k" }, hostIdentity: "verified" }),
      d: route(),
    };
    t.routesService.listForDevice.mockImplementation((async (_env: string, id: string) => [byDevice[id]]) as never);
    const result = await t.service.pending("env1");
    expect(result).toMatchObject({ total: 4, ready: 1 });
    expect(result.pending.map((step) => [step.deviceName, step.status])).toEqual([["bravo", "blocked"], ["delta", "needs-input"], ["alpha", "needs-action"]]);
  });
});

describe("SAP: looking at a device", () => {
  it("looks only inside an authorized network", async () => {
    const t = build({ device: { managementProtocols: [] } });
    t.discoveryScan.assertAuthorizedTarget.mockRejectedValue(new Error("outside") as never);
    await expect(t.service.probe("env1", "d1", "user:1")).rejects.toThrow("outside");
    expect(t.identity.identify).not.toHaveBeenCalled();
    expect(t.prisma.infraDevice.update).not.toHaveBeenCalled();
  });

  it("keeps what answered as evidence, makes a candidate only of a protocol TRACE can speak, and tries nothing", async () => {
    const t = build({ device: { managementProtocols: ["NONE"] } });
    t.setAnswering([22, 5985]);
    const step = await t.service.probe("env1", "d1", "user:1");
    expect(t.devices.update).toHaveBeenCalledWith("env1", "d1", "user:1", { managementProtocols: ["SSH"] });
    expect(step).toMatchObject({ status: "needs-input", prompt: { kind: "credential", protocol: "SSH" } });
    expect(step.identification).toMatchObject({ basis: "inferred", evidence: expect.arrayContaining(["Answers on port 22, 5985"]) });
    expect(t.polling.pollDevice).not.toHaveBeenCalled();
    expect(t.credentials.create).not.toHaveBeenCalled();
  });

  it("a person can say how a device is managed — only something a person enrolls per device, and only what TRACE can speak", async () => {
    const t = build({ device: { managementProtocols: [] } });
    await expect(t.service.chooseProtocol("env1", "d1", "user:1", "VENYA_AGENT" as never)).rejects.toThrow(BadRequestException);
    await expect(t.service.chooseProtocol("env1", "d1", "user:1", "WINDOWS_WINRM" as never)).rejects.toThrow(/cannot manage devices over WINDOWS_WINRM yet/);
    await t.service.chooseProtocol("env1", "d1", "user:1", "SNMP_V3" as never);
    expect(t.devices.update).toHaveBeenCalledWith("env1", "d1", "user:1", { managementProtocols: ["SNMP_V3"] });
  });

  it("shows who is at the address without recording or presenting anything, and says whether it matches the record", async () => {
    const t = build();
    const seen = await t.service.presentedIdentity("env1", "d1", "SSH" as never);
    expect(t.sshConnector.probeIdentity).toHaveBeenCalledWith("10.0.0.5", 22);
    expect(seen).toMatchObject({ kind: "ssh-host-key", endpoint: "10.0.0.5:22", presented: HOST_KEY, keyType: "ssh-ed25519", recorded: null, matchesRecorded: null });
    expect(seen.sha256).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(t.routesService.acceptSeenIdentity).not.toHaveBeenCalled();
    expect(t.credentials.create).not.toHaveBeenCalled();

    const recorded = build({ routes: [route({ hostKeyFingerprint: OTHER_KEY })] });
    await expect(recorded.service.presentedIdentity("env1", "d1", "SSH" as never)).resolves.toMatchObject({ recorded: OTHER_KEY, matchesRecorded: false });
  });
});

describe("SAP: answering", () => {
  const key = { username: "root", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET-KEY-MATERIAL\n-----END OPENSSH PRIVATE KEY-----" };
  const answer = (over: Record<string, unknown> = {}) => ({ protocol: "SSH", method: "private-key", values: key, hostIdentity: HOST_KEY, ...over }) as never;

  it("once signed in, asks the device what it is — and not before", async () => {
    const refused = build();
    refused.polling.pollDevice.mockResolvedValue({ onlineState: "OFFLINE", detail: "SSH connection failed: All configured authentication methods failed" });
    await refused.service.answer("env1", "d1", "user:1", answer());
    expect(refused.identity.readFacts).not.toHaveBeenCalled();

    const accepted = build();
    await accepted.service.answer("env1", "d1", "user:1", answer());
    expect(accepted.identity.readFacts).toHaveBeenCalledWith("env1", "d1", "user:1");
  });

  it("stores the credential for this device only, proves it works on that route, and marks the device managed", async () => {
    const t = build();
    t.polling.pollDevice.mockImplementation(async () => {
      t.setRoutes([route({ state: "ready", credential: { id: "cred-new", label: "web-1 — SSH" }, hostKeyFingerprint: HOST_KEY, hostIdentity: "trusted-on-first-use" })]);
      return { onlineState: "ONLINE" };
    });
    const result = await t.service.answer("env1", "d1", "user:1", answer());
    expect(t.credentials.create).toHaveBeenCalledWith("env1", { label: "web-1 — SSH", protocol: "SSH", deviceId: "d1", payload: key });
    expect(t.polling.pollDevice).toHaveBeenCalledWith("env1", "d1", "SSH");
    expect(t.devices.markEnrolled).toHaveBeenCalledWith("env1", "d1", "user:1");
    expect(result).toMatchObject({ attempt: { ok: true }, step: { status: "ready", stage: "managed" } });
  });

  it("records the identity the person saw BEFORE the credential exists, so only that identity can receive it", async () => {
    const t = build();
    const order: string[] = [];
    t.routesService.acceptSeenIdentity.mockImplementation((async () => (order.push("identity recorded"), true)) as never);
    t.credentials.create.mockImplementation((async () => (order.push("credential stored"), { id: "cred-new" })) as never);
    t.polling.pollDevice.mockImplementation((async () => (order.push("host contacted"), { onlineState: "ONLINE" })) as never);
    await t.service.answer("env1", "d1", "user:1", answer());
    expect(order).toEqual(["identity recorded", "credential stored", "host contacted"]);
    expect(t.routesService.acceptSeenIdentity).toHaveBeenCalledWith("rt1", HOST_KEY, "user:1");
  });

  it("refuses an SSH answer for a host nobody has looked at: nothing stored, nothing contacted", async () => {
    const t = build();
    await expect(t.service.answer("env1", "d1", "user:1", answer({ hostIdentity: undefined }))).rejects.toThrow(/presents one only to an identity someone has seen/);
    expect(t.credentials.create).not.toHaveBeenCalled();
    expect(t.polling.pollDevice).not.toHaveBeenCalled();
  });

  it("refuses when the identity given is not the one on record, or first contact happened in between with another", async () => {
    const recorded = build({ routes: [route({ hostKeyFingerprint: OTHER_KEY })] });
    await expect(recorded.service.answer("env1", "d1", "user:1", answer())).rejects.toThrow(ConflictException);
    expect(recorded.credentials.create).not.toHaveBeenCalled();

    const raced = build();
    raced.routesService.acceptSeenIdentity.mockResolvedValue(false as never);
    raced.prisma.infraAccessRoute.findUnique.mockResolvedValue({ hostKeyFingerprint: OTHER_KEY } as never);
    await expect(raced.service.answer("env1", "d1", "user:1", answer())).rejects.toThrow(/contacted in the meantime/);
    expect(raced.credentials.create).not.toHaveBeenCalled();
  });

  it("does not keep a credential the host refused; keeps one when the host could not be reached", async () => {
    const refused = build();
    refused.polling.pollDevice.mockResolvedValue({ onlineState: "OFFLINE", detail: "SSH connection failed: All configured authentication methods failed" });
    const result = await refused.service.answer("env1", "d1", "user:1", answer());
    expect(result.attempt).toEqual({ ok: false, kind: "authentication", reason: "SSH connection failed: All configured authentication methods failed" });
    expect(refused.credentials.remove).toHaveBeenCalledWith("env1", "cred-new");
    expect(refused.devices.markEnrolled).not.toHaveBeenCalled();

    const down = build();
    down.polling.pollDevice.mockResolvedValue({ onlineState: "OFFLINE", detail: "SSH connection failed: connect ETIMEDOUT 10.0.0.5:22" });
    expect((await down.service.answer("env1", "d1", "user:1", answer())).attempt).toMatchObject({ ok: false, kind: "unreachable" });
    expect(down.credentials.remove).not.toHaveBeenCalled();
  });

  it("when a different machine answers than the one seen: an identity problem, and the device is not marked managed", async () => {
    const t = build();
    t.polling.pollDevice.mockImplementation(async () => {
      t.setRoutes([route({ state: "identity-changed", credential: { id: "cred-new", label: "k" }, hostKeyFingerprint: HOST_KEY })]);
      return { onlineState: "OFFLINE", detail: "refused" };
    });
    const result = await t.service.answer("env1", "d1", "user:1", answer());
    expect(result).toMatchObject({ attempt: { ok: false, kind: "identity" }, step: { status: "blocked", stage: "identity" } });
    expect(t.devices.markEnrolled).not.toHaveBeenCalled();
  });

  it("is not a second way to replace a credential: refused unless TRACE is asking, and only for the protocol it asked about", async () => {
    const managed = build({ device: { enrollmentStatus: "ENROLLED" }, routes: [route({ state: "ready", credential: { id: "c", label: "k" }, hostKeyFingerprint: HOST_KEY })] });
    await expect(managed.service.answer("env1", "d1", "user:1", answer())).rejects.toThrow(ConflictException);
    const asking = build();
    await expect(asking.service.answer("env1", "d1", "user:1", answer({ protocol: "PROXMOX_API", method: "api-token", values: { tokenUser: "root@pam", tokenId: "t", tokenSecret: "s" } }))).rejects.toThrow(ConflictException);
    expect(managed.credentials.create).not.toHaveBeenCalled();
    expect(asking.credentials.create).not.toHaveBeenCalled();
  });

  it("what was typed appears in no audit entry and no result", async () => {
    const t = build();
    t.polling.pollDevice.mockResolvedValue({ onlineState: "OFFLINE", detail: "SSH connection failed: All configured authentication methods failed" });
    const result = await t.service.answer("env1", "d1", "user:1", answer({ method: "password", values: { username: "root", password: "hunter2-very-secret" } }));
    expect(JSON.stringify(result)).not.toContain("hunter2-very-secret");
    expect(t.audited()).not.toContain("hunter2-very-secret");
    expect(t.audited()).toContain("sap.credential-discarded");
  });
});

describe("SAP: what an answer may contain", () => {
  const ssh = descriptorFor("SSH" as never)!;

  it("takes exactly the fields of the chosen method", () => {
    expect(payloadFromAnswer(ssh, "password", { username: "  root ", password: " keep my spaces " })).toEqual({ username: "root", password: " keep my spaces " });
    expect(payloadFromAnswer(ssh, "private-key", { username: "root", privateKey: "KEY", passphrase: "" })).toEqual({ username: "root", privateKey: "KEY" });
  });

  it.each([
    ["a field the method does not have (a port, a pinned identity)", "password", { username: "root", password: "x", hostKeyFingerprint: "attacker-chosen" }, /Not part of "Password": hostKeyFingerprint/],
    ["a field of another method", "password", { username: "root", password: "x", privateKey: "KEY" }, /Not part of/],
    ["a missing required field", "password", { username: "root" }, /Password is needed/],
    ["a blank name", "password", { username: "   ", password: "x" }, /Username is needed/],
    ["a non-text value", "password", { username: "root", password: { $ne: null } }, /Password must be text/],
    ["an over-long value", "password", { username: "r".repeat(257), password: "x" }, /longer than 256/],
    ["an unknown method", "kerberos", { username: "root" }, /no way of signing in called "kerberos"/],
  ])("refuses %s — naming the field, never the value", (_what, method, values, message) => {
    let said = "";
    try {
      payloadFromAnswer(ssh, method, values);
    } catch (error) {
      said = (error as Error).message;
    }
    expect(said).toMatch(message);
    expect(said).not.toMatch(/attacker-chosen|KEY\b/);
  });

  it("holds a choice to its choices, and every descriptor is self-consistent with secrets marked as secrets", () => {
    const snmp = descriptorFor("SNMP_V3" as never)!;
    expect(() => payloadFromAnswer(snmp, "auth-only", { username: "u", authProtocol: "SHA512", authKey: "k" })).toThrow(/must be one of: SHA, MD5/);
    expect(payloadFromAnswer(snmp, "auth-only", { username: "u", authProtocol: "SHA", authKey: "k" })).toEqual({ username: "u", authProtocol: "SHA", authKey: "k" });
    for (const descriptor of allDescriptors()) {
      expect(new Set(descriptor.authMethods.map((method) => method.id)).size).toBe(descriptor.authMethods.length);
      expect(descriptor.enrollment === "provider" ? descriptor.authMethods.length === 0 : descriptor.authMethods.length > 0).toBe(true);
      for (const method of descriptor.authMethods) {
        expect(new Set(method.fields.map((field) => field.name)).size).toBe(method.fields.length);
        for (const field of method.fields) {
          if (/password|secret|key|passphrase/i.test(field.name)) expect(field.kind).toMatch(/^secret/);
          if (field.kind === "choice") expect(field.choices?.length).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe("SAP: reading evidence", () => {
  it("never presents a hint as more than a hint", () => {
    const base = device() as never as Parameters<typeof identify>[0];
    expect(identify(base)).toEqual({ likely: "Unknown — nothing has been observed yet", basis: "unknown", evidence: [] });
    expect(identify({ ...base, probedAt: new Date(), probeEvidence: { ports: [{ port: 8006, open: true, protocolHint: "PROXMOX_API" }] } })).toMatchObject({ likely: "Proxmox VE host", basis: "inferred" });
    expect(identify({ ...base, enrollmentStatus: "ENROLLED" } as never)).toMatchObject({ basis: "observed", evidence: ["TRACE has signed in to it"] });
    expect(identify({ ...base, probeEvidence: "garbage" as never, probedAt: new Date() })).toMatchObject({ evidence: ["Answered on none of the management ports TRACE checks"] });
  });

  it("tells a refused credential from a host that is not there, and describes a host key the way ssh-keygen -lf does", () => {
    expect(classifyFailure("SSH connection failed: All configured authentication methods failed")).toBe("authentication");
    expect(classifyFailure("Proxmox API returned 401")).toBe("authentication");
    expect(classifyFailure("connect ECONNREFUSED 10.0.0.5:22")).toBe("unreachable");
    expect(classifyFailure("Timed out while waiting for handshake")).toBe("unreachable");
    expect(classifyFailure("Host key mismatch")).toBe("identity");
    expect(classifyFailure(undefined)).toBe("unknown");
    expect(describeHostKey(HOST_KEY)).toEqual({ keyType: "ssh-ed25519", sha256: expect.stringMatching(/^SHA256:[A-Za-z0-9+/]{43}$/) });
    expect(describeHostKey("AAAA").keyType).toBeNull();
  });
});
