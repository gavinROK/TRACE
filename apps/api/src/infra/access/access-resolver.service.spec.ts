import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { assertUnchanged, bindingOf, describeDestination } from "./access-resolver.service";
import { buildAccessFixture } from "./access.testing";

describe("AccessResolverService", () => {
  const fixture = buildAccessFixture();
  const { resolver } = fixture;
  const ssh = { executeCommand: jest.fn() };
  const venya = { executeCommand: jest.fn(), inspectCommand: jest.fn() };
  const proxmox = { performAction: jest.fn() };
  const snmp = { getHealth: jest.fn() };

  beforeEach(() => {
    fixture.reset();
    Object.assign(fixture.connectors, { SSH: ssh, VENYA_AGENT: venya, PROXMOX_API: proxmox, SNMP_V3: snmp });
  });

  it("resolves a direct SSH device to its address, port and its own credential", async () => {
    fixture.addDevice({ id: "d1", name: "web-1", ipAddresses: ["10.0.0.5", "10.0.0.6"], managementProtocols: ["SSH"], managementPort: 2222 });
    fixture.credentials.push({ id: "cred-own", protocol: "SSH", deviceId: "d1", payload: { username: "ops", password: "pw" } });
    fixture.credentials.push({ id: "cred-shared", protocol: "SSH", deviceId: null, payload: { username: "shared" } });

    const access = await resolver.resolveByName("env1", "web-1", "executeCommand");

    expect(bindingOf(access)).toEqual({
      deviceId: "d1",
      deviceName: "web-1",
      protocol: "SSH",
      provider: "DIRECT",
      destination: "10.0.0.5",
      port: 2222,
      credentialId: "cred-own",
      credentialScope: "device",
      routeId: "route-d1-SSH",
      hostIdentity: expect.stringMatching(/^[0-9a-f]{64}$/), // a digest of the recorded host key, not the key
      context: null,
    });
    expect(describeDestination(access)).toBe("ssh://10.0.0.5:2222");
    expect(access.connector).toBe(ssh);
    expect(access.credential.payload).toMatchObject({ username: "ops", port: 2222 });
  });

  it("says when the credential that would be presented is shared by the whole environment", async () => {
    fixture.addDevice({ id: "d1", name: "web-1", ipAddresses: ["10.0.0.5"], managementProtocols: ["SSH"] });
    fixture.credentials.push({ id: "cred-shared", protocol: "SSH", deviceId: null, payload: { username: "shared" } });

    const access = await resolver.resolveByName("env1", "web-1", "executeCommand");

    expect(access).toMatchObject({ credentialId: "cred-shared", credentialScope: "environment" });
  });

  it("routes an executor-managed device through venya, and never falls back to SSH for it", async () => {
    fixture.addDevice({ id: "d2", name: "exec-1", ipAddresses: ["exec-1"], managementProtocols: ["VENYA_AGENT"] });
    fixture.credentials.push({ id: "cred-venya", protocol: "VENYA_AGENT", deviceId: null, payload: { serverUrl: "https://core", accessToken: "tok" } });
    fixture.credentials.push({ id: "cred-ssh", protocol: "SSH", deviceId: null, payload: { username: "shared" } });

    const access = await resolver.resolveByName("env1", "exec-1", "executeCommand");

    expect(access).toMatchObject({ protocol: "VENYA_AGENT", provider: "VENYA", destination: "exec-1", credentialId: "cred-venya" });
    expect(describeDestination(access)).toBe("venya://exec-1");
  });

  it("takes the first claimed protocol that can do the operation AND has a credential", async () => {
    fixture.addDevice({ id: "d3", name: "sw-1", ipAddresses: ["10.0.0.9"], managementProtocols: ["SNMP_V3", "VENYA_AGENT", "SSH"] });
    fixture.credentials.push({ id: "cred-ssh", protocol: "SSH", deviceId: "d3", payload: { username: "ops" } });

    const access = await resolver.resolveByName("env1", "sw-1", "executeCommand");

    expect(access.protocol).toBe("SSH"); // SNMP cannot run commands; venya has no credential here
  });

  it("keeps the console's long-standing SSH fallback and its error messages", async () => {
    fixture.addDevice({ id: "d4", name: "switch", ipAddresses: ["10.0.0.2"], managementProtocols: ["SNMP_V3"] });
    await expect(resolver.resolveByName("env1", "switch", "executeCommand")).rejects.toThrow('No SSH credential enrolled for device "switch"');

    fixture.credentials.push({ id: "cred-ssh", protocol: "SSH", deviceId: null, payload: { username: "ops" } });
    const access = await resolver.resolveByName("env1", "switch", "executeCommand");
    expect(access).toMatchObject({ protocol: "SSH", credentialScope: "environment" });
  });

  it("refuses a device with no address, an unknown device, and an action no enrolled protocol supports", async () => {
    fixture.addDevice({ id: "d5", name: "ghost", ipAddresses: [], managementProtocols: ["SSH"] });
    await expect(resolver.resolveByName("env1", "ghost", "executeCommand")).rejects.toThrow(BadRequestException);
    await expect(resolver.resolveByName("env1", "nobody", "executeCommand")).rejects.toThrow(NotFoundException);
    await expect(resolver.resolveById("env1", "missing", "performAction")).rejects.toThrow(NotFoundException);

    fixture.addDevice({ id: "d6", name: "sw", ipAddresses: ["10.0.0.3"], managementProtocols: ["SNMP_V3"] });
    await expect(resolver.resolveById("env1", "d6", "performAction")).rejects.toThrow('No enrolled protocol on "sw" supports performing actions');
  });

  it("never resolves a device from another environment", async () => {
    fixture.addDevice({ id: "d7", name: "web-1", environmentId: "env2", ipAddresses: ["10.9.9.9"], managementProtocols: ["SSH"] });
    await expect(resolver.resolveByName("env1", "web-1", "executeCommand")).rejects.toThrow(NotFoundException);
    await expect(resolver.resolveById("env1", "d7", "performAction")).rejects.toThrow(NotFoundException);
  });

  it("binds an action to the device details the connector acts on, so a different guest behind the same address is a different target", async () => {
    const guest = fixture.addDevice({ id: "vm1", name: "vm-101", ipAddresses: ["10.0.0.2"], managementProtocols: ["PROXMOX_API"], providerRef: { node: "pve", vmid: 101 } });
    fixture.credentials.push({ id: "cred-pve", protocol: "PROXMOX_API", deviceId: null, payload: { tokenId: "x" } });

    const before = await resolver.resolveById("env1", "vm1", "performAction");
    expect(before.metadata).toEqual({ node: "pve", vmid: 101 });
    expect(before.context).toMatch(/^[0-9a-f]{64}$/);

    guest.providerRef = { vmid: 101, node: "pve" }; // same details, different key order
    expect((await resolver.resolveById("env1", "vm1", "performAction")).context).toBe(before.context);

    guest.providerRef = { node: "pve", vmid: 102 };
    const after = await resolver.resolveById("env1", "vm1", "performAction");
    expect(after.context).not.toBe(before.context);
    expect(() => assertUnchanged(bindingOf(before), bindingOf(after))).toThrow(ConflictException);
  });

  it("carries the decrypted credential for the call, but not into anything that serializes the result", async () => {
    fixture.addDevice({ id: "d1", name: "web-1", ipAddresses: ["10.0.0.5"], managementProtocols: ["SSH"] });
    fixture.credentials.push({ id: "cred-own", protocol: "SSH", deviceId: "d1", payload: { username: "ops", password: "hunter2-very-secret" } });

    const access = await resolver.resolveByName("env1", "web-1", "executeCommand");

    expect(access.credential.payload).toMatchObject({ password: "hunter2-very-secret" });
    expect(JSON.stringify(access)).not.toContain("hunter2-very-secret");
    expect(JSON.stringify({ ...access })).not.toContain("hunter2-very-secret");
    expect(JSON.stringify(bindingOf(access))).not.toContain("hunter2-very-secret");
  });
});

describe("assertUnchanged", () => {
  const approved = {
    deviceId: "d1",
    deviceName: "web-1",
    protocol: "SSH" as const,
    provider: "DIRECT" as const,
    destination: "10.0.0.5",
    port: null,
    credentialId: "cred-1",
    credentialScope: "device" as const,
    routeId: "r1",
    hostIdentity: "h1",
    context: null,
  };

  it("accepts the identical target", () => {
    expect(() => assertUnchanged(approved, { ...approved })).not.toThrow();
  });

  it.each([
    ["deviceId", { deviceId: "d2" }, "the device this name refers to"],
    ["protocol", { protocol: "VENYA_AGENT" as const }, "the protocol used to reach it"],
    ["provider", { provider: "VENYA" as const }, "how it is reached"],
    ["destination", { destination: "203.0.113.66" }, "the address the request goes to"],
    ["port", { port: 2222 }, "the port"],
    ["credentialId", { credentialId: "cred-2" }, "the credential that would be presented"],
    ["credentialScope", { credentialScope: "environment" as const }, "the scope of that credential"],
    ["routeId", { routeId: "r2" }, "the access route"],
    ["hostIdentity", { hostIdentity: "h2" }, "the identity the host has proved"],
    ["hostIdentity (forgotten)", { hostIdentity: null }, "the identity the host has proved"],
    ["context", { context: "abc" }, "the device details the action depends on"],
  ])("refuses when %s moved, and says which part", (_field, change, label) => {
    let thrown: unknown;
    try {
      assertUnchanged(approved, { ...approved, ...change });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConflictException);
    expect((thrown as Error).message).toContain(label);
    expect((thrown as Error).message).toContain("nothing was run");
  });
});
