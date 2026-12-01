import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { InfraAccessProvider, InfraManagementProtocol, Prisma, type InfraAccessRoute } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { looksLikeHostKey, requiresAcceptedIdentity } from "../connectors/host-identity";

/**
 * Access routes: one way of reaching one device with one protocol, and
 * the only thing that causes a credential to be presented anywhere
 * (docs/adr/0006-access-routes.md).
 *
 * A route is derived from the device record the first time it is
 * needed, and from then on it is kept, not re-derived: it remembers
 * which credential it presents and what the host proved itself to be.
 * Three rules follow from that:
 *
 * 1. **The host's identity belongs to the route.** A credential shared
 *    by two hosts has two routes and two identities.
 * 2. **A device's own credential always wins** over one shared by the
 *    environment, unless a person assigned the route's credential by
 *    hand.
 * 3. **A shared credential follows a device only while the device is
 *    demonstrably the same machine.** If the device's address changes
 *    and the route has a recorded host identity, the route follows —
 *    the identity check will refuse a different machine before anything
 *    is presented. If there is no recorded identity, the shared
 *    credential is taken off the route until a person assigns one.
 */
@Injectable()
export class AccessRoutesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  static providerFor(protocol: InfraManagementProtocol): InfraAccessProvider {
    return protocol === InfraManagementProtocol.VENYA_AGENT ? InfraAccessProvider.VENYA : InfraAccessProvider.DIRECT;
  }

  /** The route for this device and protocol, brought in line with the
   * device record. Undefined when the device is not in the environment
   * or has no address to route to. */
  async routeFor(environmentId: string, deviceId: string, protocol: InfraManagementProtocol): Promise<InfraAccessRoute | undefined> {
    const device = await this.prisma.infraDevice.findFirst({
      where: { id: deviceId, environmentId },
      select: { id: true, ipAddresses: true, managementPort: true },
    });
    const endpoint = device?.ipAddresses[0];
    if (!device || !endpoint) return undefined;
    const port = device.managementPort ?? null;
    const provider = AccessRoutesService.providerFor(protocol);
    const key = { deviceId_protocol_provider: { deviceId, protocol, provider } };

    const [own, shared] = await Promise.all([
      this.prisma.infraCredential.findFirst({ where: { environmentId, protocol, deviceId }, orderBy: { createdAt: "desc" }, select: { id: true } }),
      this.prisma.infraCredential.findFirst({ where: { environmentId, protocol, deviceId: null }, orderBy: { createdAt: "desc" }, select: { id: true } }),
    ]);

    let route = await this.prisma.infraAccessRoute.findUnique({ where: key });
    if (!route) {
      try {
        return await this.prisma.infraAccessRoute.create({
          data: { environmentId, deviceId, protocol, provider, endpoint, port, credentialId: own?.id ?? shared?.id ?? null },
        });
      } catch (error) {
        // Two requests derived it at once; the other one's row stands.
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
        route = await this.prisma.infraAccessRoute.findUnique({ where: key });
        if (!route) throw error;
      }
    }

    const change: Prisma.InfraAccessRouteUncheckedUpdateInput = {};
    const moved = route.endpoint !== endpoint || (route.port ?? null) !== port;
    if (moved) {
      change.endpoint = endpoint;
      change.port = port;
    }

    if (!route.credentialAssignedBy && own && route.credentialId !== own.id) {
      // Rule 2.
      change.credentialId = own.id;
      change.credentialWithheldAt = null;
    } else if (moved && route.credentialId && !route.hostKeyFingerprint && provider === InfraAccessProvider.DIRECT && (await this.isShared(route.credentialId))) {
      // Rule 3: nothing ties the new address to the machine this
      // credential was being presented to.
      change.credentialId = null;
      change.credentialAssignedBy = null;
      change.credentialWithheldAt = new Date();
    } else if (!route.credentialId && !route.credentialWithheldAt) {
      // Its credential was deleted (or never existed): derive again.
      const next = own?.id ?? shared?.id ?? null;
      if (next) change.credentialId = next;
    }

    if (Object.keys(change).length === 0) return route;
    return this.prisma.infraAccessRoute.update({ where: { id: route.id }, data: change });
  }

  private async isShared(credentialId: string): Promise<boolean> {
    const credential = await this.prisma.infraCredential.findUnique({ where: { id: credentialId }, select: { deviceId: true } });
    return credential !== null && credential.deviceId === null;
  }

  /** Carries over an identity recorded before routes existed (it was
   * kept inside the device's own credential). Not a new act of trust:
   * the pin already stood. Never replaces an identity on the route. */
  async adoptLegacyIdentity(routeId: string, fingerprint: string): Promise<boolean> {
    const recorded = await this.prisma.infraAccessRoute.updateMany({
      where: { id: routeId, hostKeyFingerprint: null },
      data: { hostKeyFingerprint: fingerprint, hostKeyPinnedAt: new Date(), hostKeyVerifiedBy: null, hostKeyAcceptedBy: null },
    });
    return recorded.count === 1;
  }

  /**
   * A person looked at what answers on this route and accepted it. This
   * is the only way a route gains an identity, and without one nothing
   * is presented on it. Atomic: it records only where no identity
   * stands, so two people — or a person and a race — cannot each
   * install a different one. Returns whether this call recorded it.
   */
  async acceptSeenIdentity(routeId: string, fingerprint: string, actor: string): Promise<boolean> {
    const recorded = await this.prisma.infraAccessRoute.updateMany({
      where: { id: routeId, hostKeyFingerprint: null },
      data: {
        hostKeyFingerprint: fingerprint,
        hostKeyPinnedAt: new Date(),
        hostKeyAcceptedBy: actor,
        hostKeyVerifiedBy: null,
        lastIdentityMismatchAt: null,
        lastIdentityMismatchFingerprint: null,
      },
    });
    return recorded.count === 1;
  }

  /** The same, as a person's request on a route they named. */
  async acceptHostIdentity(environmentId: string, deviceId: string, routeId: string, fingerprint: string, actor: string) {
    const route = await this.requireRoute(environmentId, deviceId, routeId);
    if (!requiresAcceptedIdentity(route)) throw new BadRequestException(`A ${route.protocol} route does not carry a host identity to accept`);
    if (!looksLikeHostKey(fingerprint)) throw new BadRequestException("That is not a host key as TRACE shows one");
    if (route.hostKeyFingerprint) {
      if (route.hostKeyFingerprint === fingerprint) return route;
      throw new ConflictException("This route already has an identity on record, and it is a different one. If the host was replaced, reset the identity first — then look at what answers and accept it.");
    }
    if (!(await this.acceptSeenIdentity(route.id, fingerprint, actor))) {
      throw new ConflictException("An identity was recorded for this route in the meantime. Look at the route again.");
    }
    return this.requireRoute(environmentId, deviceId, routeId);
  }

  /** A credential was just enrolled for this device: it is the device's
   * own, enrolling it was a deliberate act, so its routes use it. */
  async onDeviceCredentialEnrolled(deviceId: string, protocol: InfraManagementProtocol, credentialId: string): Promise<void> {
    await this.prisma.infraAccessRoute.updateMany({
      where: { deviceId, protocol },
      data: { credentialId, credentialAssignedBy: null, credentialWithheldAt: null },
    });
  }

  /** Why a route cannot be used, when the reason is one TRACE imposed:
   * a credential it took away, trust that has run out, or an identity
   * nobody has accepted. */
  async explainWithheld(environmentId: string, deviceId: string, protocol: InfraManagementProtocol): Promise<string | undefined> {
    const route = await this.prisma.infraAccessRoute.findFirst({ where: { environmentId, deviceId, protocol } });
    if (!route) return undefined;
    if (isTrustExpired(route)) {
      return `Trust in this device's ${protocol} route expired on ${route.trustExpiresAt?.toISOString().slice(0, 10)}. Nothing is presented to it until a person renews the trust on the route.`;
    }
    if (route.credentialId && !route.hostKeyFingerprint && requiresAcceptedIdentity(route)) {
      return `Nobody has accepted the identity of the host at ${route.endpoint}${route.port ? `:${route.port}` : ""} yet. TRACE presents a credential only to an identity a person has looked at and accepted — open the device and look at what answers.`;
    }
    if (route.credentialId === null && route.credentialWithheldAt) {
      return `No ${protocol} credential is offered to this device: it was taken off the route (the device's address changed before TRACE had recorded the host's identity, or a person revoked it). Enroll a credential for the device, or assign one to its route, to use it again.`;
    }
    return undefined;
  }

  /** How an attempt to reach the device on this route went. A refused
   * identity is kept as evidence — never as a new identity. */
  async recordContact(routeId: string, outcome: { ok: boolean; reason?: string; mismatchFingerprint?: string }): Promise<void> {
    const now = new Date();
    await this.prisma.infraAccessRoute.updateMany({
      where: { id: routeId },
      data: {
        lastContactAt: now,
        lastContactOk: outcome.ok,
        lastFailureReason: outcome.ok ? null : (outcome.reason ?? "The attempt failed.").slice(0, 500),
        ...(outcome.mismatchFingerprint ? { lastIdentityMismatchAt: now, lastIdentityMismatchFingerprint: outcome.mismatchFingerprint.slice(0, 4096) } : {}),
      },
    });
  }

  /** How long the route stays trusted without a person looking at it
   * again. `days: null` means no expiry. Setting it also renews it. */
  async setTrustExpiry(environmentId: string, deviceId: string, routeId: string, days: number | null) {
    const route = await this.requireRoute(environmentId, deviceId, routeId);
    return this.prisma.infraAccessRoute.update({
      where: { id: route.id },
      data: { trustExpiresAt: days === null ? null : new Date(Date.now() + days * 86_400_000) },
    });
  }

  /** Stop using this route: its credential is taken off and is not
   * derived again until a person assigns one. The recorded host
   * identity is kept — revoking is not forgetting. */
  async revoke(environmentId: string, deviceId: string, routeId: string, actor: string) {
    const route = await this.requireRoute(environmentId, deviceId, routeId);
    // Recorded as a person's decision, so that not even the device's
    // own credential is put back by itself.
    return this.prisma.infraAccessRoute.update({
      where: { id: route.id },
      data: { credentialId: null, credentialAssignedBy: `revoked-by:${actor}`, credentialWithheldAt: new Date() },
    });
  }

  /** Every route of a device, each brought in line with the device
   * record first, with what a person needs to judge it — never a secret. */
  async listForDevice(environmentId: string, deviceId: string) {
    const device = await this.prisma.infraDevice.findFirst({ where: { id: deviceId, environmentId }, select: { id: true, managementProtocols: true } });
    if (!device) throw new NotFoundException("Device not found");
    for (const protocol of device.managementProtocols) await this.routeFor(environmentId, deviceId, protocol);
    const routes = await this.prisma.infraAccessRoute.findMany({
      where: { environmentId, deviceId },
      orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
      include: { credential: { select: { id: true, label: true, deviceId: true } } },
    });
    return routes.map(({ credential, ...route }) => ({
      ...route,
      credential: credential ? { id: credential.id, label: credential.label, scope: credential.deviceId ? ("device" as const) : ("environment" as const) } : null,
      hostIdentity: identityLevelOf(route),
      state: stateOf(route),
    }));
  }

  private async requireRoute(environmentId: string, deviceId: string, routeId: string): Promise<InfraAccessRoute> {
    const route = await this.prisma.infraAccessRoute.findFirst({ where: { id: routeId, deviceId, environmentId } });
    if (!route) throw new NotFoundException("Access route not found");
    return route;
  }

  /** A person decides which credential this route presents. */
  async assignCredential(environmentId: string, deviceId: string, routeId: string, credentialId: string, actor: string) {
    const route = await this.requireRoute(environmentId, deviceId, routeId);
    const credential = await this.prisma.infraCredential.findFirst({ where: { id: credentialId, environmentId }, select: { id: true, protocol: true, deviceId: true } });
    if (!credential) throw new NotFoundException("Credential not found");
    if (credential.protocol !== route.protocol) throw new BadRequestException(`That credential is for ${credential.protocol}; this route speaks ${route.protocol}`);
    if (credential.deviceId && credential.deviceId !== deviceId) throw new BadRequestException("That credential was enrolled for a different device");
    return this.prisma.infraAccessRoute.update({
      where: { id: route.id },
      data: { credentialId: credential.id, credentialAssignedBy: actor, credentialWithheldAt: null },
    });
  }

  /** The host was legitimately replaced or reinstalled: forget what it
   * used to prove. This trusts nothing new — the route is left without
   * an identity, so nothing is presented on it until a person looks at
   * what answers now and accepts it. */
  async forgetHostIdentity(environmentId: string, deviceId: string, routeId: string) {
    const route = await this.requireRoute(environmentId, deviceId, routeId);
    return this.prisma.infraAccessRoute.update({
      where: { id: route.id },
      data: { hostKeyFingerprint: null, hostKeyPinnedAt: null, hostKeyVerifiedBy: null, hostKeyAcceptedBy: null, lastIdentityMismatchAt: null, lastIdentityMismatchFingerprint: null },
    });
  }

  /** A person checked the fingerprint against the host itself. */
  async confirmHostIdentity(environmentId: string, deviceId: string, routeId: string, fingerprint: string, actor: string) {
    const route = await this.requireRoute(environmentId, deviceId, routeId);
    if (!route.hostKeyFingerprint) throw new BadRequestException("TRACE has not connected to this host yet, so there is no identity to confirm");
    if (route.hostKeyFingerprint !== fingerprint) throw new BadRequestException("That is not the identity TRACE recorded for this host — do not confirm it; find out why they differ");
    return this.prisma.infraAccessRoute.update({ where: { id: route.id }, data: { hostKeyVerifiedBy: actor } });
  }
}

export function isTrustExpired(route: Pick<InfraAccessRoute, "trustExpiresAt">, now = new Date()): boolean {
  return route.trustExpiresAt !== null && route.trustExpiresAt !== undefined && route.trustExpiresAt.getTime() <= now.getTime();
}

/**
 * One word for where a route stands, in the order a person should care:
 * a host answering with a different identity outranks everything else.
 */
export type RouteState = "identity-changed" | "trust-expired" | "credential-withheld" | "needs-credential" | "needs-identity" | "failing" | "ready" | "untested";

export function stateOf(
  route: Pick<InfraAccessRoute, "protocol" | "provider" | "credentialId" | "credentialWithheldAt" | "trustExpiresAt" | "lastContactAt" | "lastContactOk" | "lastIdentityMismatchAt" | "hostKeyPinnedAt" | "hostKeyFingerprint">,
): RouteState {
  // A mismatch stands until the identity is reset or a later contact succeeded against the recorded one.
  const mismatch = route.lastIdentityMismatchAt;
  if (mismatch && !(route.lastContactOk && route.lastContactAt && route.lastContactAt > mismatch)) return "identity-changed";
  if (isTrustExpired(route)) return "trust-expired";
  if (!route.credentialId) return route.credentialWithheldAt ? "credential-withheld" : "needs-credential";
  // A credential is there, but nobody has accepted who would receive it.
  if (!route.hostKeyFingerprint && requiresAcceptedIdentity(route)) return "needs-identity";
  if (route.lastContactOk === false) return "failing";
  return route.lastContactOk ? "ready" : "untested";
}

/** How far a route's host identity is established: checked against the
 * host itself, accepted by a person who was shown it, carried over from
 * before acceptance was required, or not known at all. */
export type HostIdentityLevel = "verified" | "accepted" | "trusted-on-first-use" | "unknown";

export function identityLevelOf(route: Pick<InfraAccessRoute, "hostKeyFingerprint" | "hostKeyVerifiedBy" | "hostKeyAcceptedBy">): HostIdentityLevel {
  if (!route.hostKeyFingerprint) return "unknown";
  if (route.hostKeyVerifiedBy) return "verified";
  return route.hostKeyAcceptedBy ? "accepted" : "trusted-on-first-use";
}
