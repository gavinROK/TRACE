import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { InfraManagementProtocol } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { requiresAcceptedIdentity } from "../connectors/host-identity";
import type { ConnectorCredential } from "../connectors/connector.types";
import { AccessRoutesService, isTrustExpired } from "../routes/access-routes.service";
import { CreateCredentialDto } from "./dto/create-credential.dto";
import { MasterKeyStore } from "./master-key.store";
import { decryptSecret, encryptSecret } from "./secret-cipher";

/**
 * Owns every InfraCredential row. No other service may read or write
 * these rows directly — in particular, `getDecryptedForConnector` is the
 * only way to get plaintext back out, it is never called from a
 * controller, and nothing that returns an HTTP response ever includes a
 * decrypted payload (see credentials.controller.ts, which only returns
 * metadata).
 */
@Injectable()
export class CredentialsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MasterKeyStore) private readonly masterKeyStore: MasterKeyStore,
    @Inject(AccessRoutesService) private readonly routes: AccessRoutesService,
  ) {}

  /**
   * `managed` is for credentials another TRACE service owns end to end
   * and that must never be created through the generic credential routes
   * or an enrollment window — today, the venya session, which only
   * `VenyaService.connect` (a human-only route) may store.
   */
  async create(environmentId: string, dto: CreateCredentialDto, options: { managed?: boolean } = {}) {
    if (dto.protocol === InfraManagementProtocol.VENYA_AGENT && !options.managed) {
      throw new BadRequestException("A venya session is stored by connecting venya (Settings → venya), not as a device credential.");
    }
    const environment = await this.prisma.infraEnvironment.findUnique({ where: { id: environmentId } });
    if (!environment) {
      throw new NotFoundException("Environment not found");
    }
    if (dto.deviceId) {
      const device = await this.prisma.infraDevice.findFirst({
        where: { id: dto.deviceId, environmentId },
        select: { id: true },
      });
      if (!device) {
        throw new BadRequestException("deviceId must belong to the same environment");
      }
    }

    const masterKey = await this.masterKeyStore.getKey();
    const encrypted = encryptSecret(dto.payload, masterKey);

    const credential = await this.prisma.infraCredential.create({
      data: {
        environmentId,
        deviceId: dto.deviceId,
        label: dto.label,
        protocol: dto.protocol,
        encryptedPayload: encrypted.encryptedPayload,
        iv: encrypted.iv,
        authTag: encrypted.authTag,
      },
    });
    // Enrolling a credential for a device is a deliberate act: its
    // routes for that protocol use it from now on.
    if (dto.deviceId) await this.routes.onDeviceCredentialEnrolled(dto.deviceId, dto.protocol, credential.id);

    return this.toMetadata(credential);
  }

  async listForEnvironment(environmentId: string) {
    const credentials = await this.prisma.infraCredential.findMany({
      where: { environmentId },
      orderBy: { createdAt: "desc" },
    });
    return credentials.map((credential) => this.toMetadata(credential));
  }

  async remove(environmentId: string, credentialId: string): Promise<void> {
    const credential = await this.prisma.infraCredential.findFirst({
      where: { id: credentialId, environmentId },
      select: { id: true },
    });
    if (!credential) {
      throw new NotFoundException("Credential not found");
    }
    await this.prisma.infraCredential.delete({ where: { id: credentialId } });
  }

  /**
   * The credential this device's access route presents for a protocol,
   * decrypted for exactly one connector call. Never returned from a
   * controller.
   *
   * Which credential that is — the device's own, one shared by the
   * environment, one a person assigned, or none because TRACE withheld
   * it — is decided by the route (routes/access-routes.service.ts), not
   * looked up fresh here. The host identity recorded on the route rides
   * along in the payload as `hostKeyFingerprint`, which is where the SSH
   * connector reads its pin from.
   */
  async getDecryptedForDevice(
    environmentId: string,
    deviceId: string,
    protocol: ConnectorCredential["protocol"],
  ): Promise<ConnectorCredential | undefined> {
    const route = await this.routes.routeFor(environmentId, deviceId, protocol);
    if (!route?.credentialId) return undefined;
    // Trust that has run out presents nothing until a person renews it.
    if (isTrustExpired(route)) return undefined;
    const credential = await this.prisma.infraCredential.findFirst({ where: { id: route.credentialId, environmentId, protocol } });
    if (!credential) return undefined;

    const masterKey = await this.masterKeyStore.getKey();
    const { hostKeyFingerprint: legacyPin, ...payload } = decryptSecret(
      { encryptedPayload: credential.encryptedPayload, iv: credential.iv, authTag: credential.authTag },
      masterKey,
    ) as Record<string, unknown>;

    // Before routes existed the pin was kept inside the credential. For
    // a device's own credential that pin is unambiguous: adopt it. One
    // inside a shared credential could be any of its hosts' — it is
    // dropped, and each host is identified afresh on its own route.
    let pin = route.hostKeyFingerprint;
    if (!pin && typeof legacyPin === "string" && legacyPin && credential.deviceId === deviceId) {
      await this.routes.adoptLegacyIdentity(route.id, legacyPin);
      pin = legacyPin;
    }
    // No identity on record where the host can show one: nothing is
    // presented. A person looks at what answers and accepts it first
    // (ADR 0011) — there is no trust on first contact.
    if (!pin && requiresAcceptedIdentity(route)) return undefined;

    return {
      id: credential.id,
      scope: credential.deviceId ? "device" : "environment",
      protocol,
      payload: pin ? { ...payload, hostKeyFingerprint: pin } : payload,
      routeId: route.id,
      hostIdentity: pin ?? null,
    };
  }

  /** How an attempt on a route went — kept on the route so a person
   * can see why a connection failed, and whether the host answered with
   * a different identity. Never throws: bookkeeping must not turn a
   * result into a failure. */
  async recordRouteContact(routeId: string | undefined, outcome: { ok: boolean; reason?: string; mismatchFingerprint?: string }): Promise<void> {
    if (!routeId) return;
    try {
      await this.routes.recordContact(routeId, outcome);
    } catch {
      // the route may have been deleted meanwhile
    }
  }

  /** When a device has no usable credential because TRACE took a shared
   * one off its route, the reason — so the failure can say so. */
  explainMissing(environmentId: string, deviceId: string, protocol: ConnectorCredential["protocol"]): Promise<string | undefined> {
    return this.routes.explainWithheld(environmentId, deviceId, protocol);
  }

  /** The environment-wide (no deviceId) credential for a protocol,
   * decrypted for exactly one internal call — for a credential that
   * belongs to the environment itself rather than to one device (the
   * venya core session every VENYA_AGENT device shares). Like
   * `getDecryptedForDevice`, never returned from a controller. */
  async getDecryptedForEnvironment(
    environmentId: string,
    protocol: ConnectorCredential["protocol"],
  ): Promise<ConnectorCredential | undefined> {
    const credential = await this.prisma.infraCredential.findFirst({
      where: { environmentId, protocol, deviceId: null },
      orderBy: { createdAt: "desc" },
    });
    if (!credential) return undefined;

    const masterKey = await this.masterKeyStore.getKey();
    const payload = decryptSecret(
      { encryptedPayload: credential.encryptedPayload, iv: credential.iv, authTag: credential.authTag },
      masterKey,
    );
    return { id: credential.id, scope: "environment", protocol, payload };
  }

  /** Rewrites one field of one credential's payload, identified by row
   * id, and reports whether the row still exists. Exists for remote
   * systems that renew a bearer token mid-session (venya issues a new
   * access token on renewal and kills the old one). Writing by row id —
   * never "find whichever row holds the old value" — means a write that
   * failed earlier is repaired by the next one instead of the row being
   * stranded on a value nothing will ever match again. */
  async updatePayloadField(credentialId: string, field: string, value: string): Promise<boolean> {
    const credential = await this.prisma.infraCredential.findUnique({ where: { id: credentialId } });
    if (!credential) return false;

    const masterKey = await this.masterKeyStore.getKey();
    const payload = decryptSecret(
      { encryptedPayload: credential.encryptedPayload, iv: credential.iv, authTag: credential.authTag },
      masterKey,
    );
    const encrypted = encryptSecret({ ...payload, [field]: value }, masterKey);
    const written = await this.prisma.infraCredential.updateMany({
      where: { id: credentialId },
      data: { encryptedPayload: encrypted.encryptedPayload, iv: encrypted.iv, authTag: encrypted.authTag },
    });
    return written.count === 1;
  }

  /** One decrypted payload field of one credential row, for internal
   * use only (never returned from a controller). `undefined` when the
   * row or the field is gone. */
  async readPayloadField(credentialId: string, field: string): Promise<unknown> {
    const credential = await this.prisma.infraCredential.findUnique({ where: { id: credentialId } });
    if (!credential) return undefined;
    const masterKey = await this.masterKeyStore.getKey();
    return decryptSecret(
      { encryptedPayload: credential.encryptedPayload, iv: credential.iv, authTag: credential.authTag },
      masterKey,
    )[field];
  }

  private toMetadata(credential: { id: string; environmentId: string; deviceId: string | null; label: string; protocol: string; createdAt: Date; updatedAt: Date }) {
    return {
      id: credential.id,
      environmentId: credential.environmentId,
      deviceId: credential.deviceId,
      label: credential.label,
      protocol: credential.protocol,
      createdAt: credential.createdAt,
      updatedAt: credential.updatedAt,
    };
  }
}
