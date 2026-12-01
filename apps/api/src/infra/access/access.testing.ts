import { AccessResolverService } from "./access-resolver.service";

/**
 * A real `AccessResolverService` over in-memory inventory, connectors
 * and credentials — so specs of the services built on it exercise the
 * actual resolution logic instead of a hand-written stand-in for it.
 */
export function buildAccessFixture() {
  const devices: Record<string, unknown>[] = [];
  const connectors: Record<string, Record<string, unknown>> = {};
  const credentials: { protocol: string; deviceId: string | null; id: string; payload: Record<string, unknown> }[] = [];
  /** Devices TRACE has never connected to (no host identity on record). */
  const unidentified = new Set<string>();
  /** Devices whose shared credential TRACE took off the route, and why. */
  const withheld = new Map<string, string>();

  const prisma = {
    infraDevice: {
      findFirst: jest.fn(async ({ where }: { where: { id: string; environmentId: string } }) =>
        devices.find((device) => device.id === where.id && device.environmentId === where.environmentId) ?? null,
      ),
      findUnique: jest.fn(async ({ where }: { where: { environmentId_name: { environmentId: string; name: string } } }) =>
        devices.find((device) => device.environmentId === where.environmentId_name.environmentId && device.name === where.environmentId_name.name) ?? null,
      ),
    },
  };
  const connectorRegistry = { get: jest.fn((protocol: string) => connectors[protocol]) };
  const credentialsService = {
    getDecryptedForDevice: jest.fn(async (_environmentId: string, deviceId: string, protocol: string) => {
      const own = credentials.find((credential) => credential.protocol === protocol && credential.deviceId === deviceId);
      const shared = credentials.find((credential) => credential.protocol === protocol && credential.deviceId === null);
      const found = own ?? shared;
      if (!found) return undefined;
      // As the real service does: the credential comes with the route it
      // is presented on and the identity recorded for that host. SSH
      // hosts here count as already identified unless a test says not.
      const pin = protocol === "SSH" && !unidentified.has(deviceId) ? `hostkey-of-${deviceId}` : null;
      return {
        id: found.id,
        scope: found.deviceId ? ("device" as const) : ("environment" as const),
        protocol,
        payload: found.payload,
        routeId: `route-${deviceId}-${protocol}`,
        hostIdentity: pin,
      };
    }),
    explainMissing: jest.fn(async (_environmentId: string, deviceId: string) => withheld.get(deviceId)),
    recordRouteContact: jest.fn(async () => undefined),
  };

  const resolver = new AccessResolverService(prisma as never, connectorRegistry as never, credentialsService as never);

  return {
    resolver,
    prisma,
    connectorRegistry,
    credentialsService,
    devices,
    connectors,
    credentials,
    unidentified,
    withheld,
    addDevice(device: { id: string; name: string; ipAddresses: string[] } & Record<string, unknown>) {
      const row: { id: string; name: string; ipAddresses: string[] } & Record<string, unknown> = {
        environmentId: "env1",
        managementProtocols: [],
        managementPort: null,
        notes: null,
        providerRef: null,
        ...device,
      };
      devices.push(row);
      return row;
    },
    reset() {
      devices.length = 0;
      credentials.length = 0;
      unidentified.clear();
      withheld.clear();
      for (const key of Object.keys(connectors)) delete connectors[key];
    },
  };
}
