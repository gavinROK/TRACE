import { BadRequestException } from "@nestjs/common";
import { InfraManagementProtocol } from "@prisma/client";
import { hostIdentityKindOf, type HostIdentityKind } from "../connectors/host-identity";

/**
 * What a management protocol needs in order to be enrolled, as data.
 *
 * System Autonomous Prompting (docs/adr/0007) asks a person only for
 * what is missing. "What is missing" is read from here: each protocol
 * declares the ways it can authenticate and exactly the fields each way
 * needs. Supporting another device family is adding a descriptor (and a
 * connector), not writing another workflow — nothing in the engine
 * names a protocol.
 *
 * What a protocol can *do* is deliberately not repeated here: that comes
 * from its connector (`getCapabilities()`), so a descriptor can never
 * claim something the code cannot perform.
 */
export interface PromptField {
  /** The key in the credential payload the connector reads. */
  name: string;
  label: string;
  /** `secret` and `secret-multiline` are never echoed, logged or returned. */
  kind: "text" | "secret" | "secret-multiline" | "choice";
  required: boolean;
  choices?: readonly string[];
  placeholder?: string;
  help?: string;
  maxLength: number;
}

export interface AuthMethod {
  id: string;
  label: string;
  fields: readonly PromptField[];
  /** Something a person should know before choosing this way. */
  note?: string;
}

export interface CapabilityDescriptor {
  protocol: InfraManagementProtocol;
  label: string;
  defaultPort: number;
  /** TCP ports whose answering is a hint toward this protocol. Empty
   * when a port check cannot tell (SNMP is UDP). */
  detectedBy: readonly number[];
  /** `credential`: a person supplies one per device or environment.
   * `provider`: an execution provider holds the session; there is
   * nothing to ask for per device. */
  enrollment: "credential" | "provider";
  authMethods: readonly AuthMethod[];
  /** What the far end can prove about itself, which the route records. */
  hostIdentity: HostIdentityKind;
  providerNote?: string;
}

const text = (name: string, label: string, extra: Partial<PromptField> = {}): PromptField => ({ name, label, kind: "text", required: true, maxLength: 256, ...extra });
const secret = (name: string, label: string, extra: Partial<PromptField> = {}): PromptField => ({ name, label, kind: "secret", required: true, maxLength: 1024, ...extra });

const DESCRIPTORS: readonly CapabilityDescriptor[] = [
  {
    protocol: InfraManagementProtocol.SSH,
    label: "SSH",
    defaultPort: 22,
    detectedBy: [22],
    enrollment: "credential",
    hostIdentity: hostIdentityKindOf(InfraManagementProtocol.SSH),
    authMethods: [
      {
        id: "private-key",
        label: "Private key",
        fields: [
          text("username", "Username", { placeholder: "root" }),
          { name: "privateKey", label: "Private key", kind: "secret-multiline", required: true, maxLength: 16_384, help: "The private key file's contents (OpenSSH or PEM)." },
          secret("passphrase", "Key passphrase", { required: false, help: "Only if the key has one." }),
        ],
      },
      {
        id: "password",
        label: "Password",
        fields: [text("username", "Username", { placeholder: "root" }), secret("password", "Password")],
        note: "A key is better where the host allows one: a password can be replayed by whoever receives it.",
      },
    ],
  },
  {
    protocol: InfraManagementProtocol.PROXMOX_API,
    label: "Proxmox VE API",
    defaultPort: 8006,
    detectedBy: [8006],
    enrollment: "credential",
    hostIdentity: "none",
    authMethods: [
      {
        id: "api-token",
        label: "API token",
        fields: [
          text("tokenUser", "Token owner", { placeholder: "root@pam", help: "The user the token belongs to, with its realm." }),
          text("tokenId", "Token ID", { placeholder: "trace" }),
          secret("tokenSecret", "Token secret"),
        ],
      },
      {
        id: "password",
        label: "Account password",
        fields: [text("username", "Username", { placeholder: "root@pam" }), secret("password", "Password")],
        note: "Fine to get started. A token can be revoked on its own and limited in what it may do; the account password cannot.",
      },
    ],
  },
  {
    protocol: InfraManagementProtocol.SNMP_V3,
    label: "SNMPv3",
    defaultPort: 161,
    detectedBy: [],
    enrollment: "credential",
    hostIdentity: "none",
    authMethods: [
      {
        id: "auth-priv",
        label: "Authentication and privacy",
        fields: [
          text("username", "Security name"),
          { name: "authProtocol", label: "Authentication", kind: "choice", required: true, choices: ["SHA", "MD5"], maxLength: 8 },
          secret("authKey", "Authentication passphrase"),
          { name: "privProtocol", label: "Privacy", kind: "choice", required: true, choices: ["AES", "DES"], maxLength: 8 },
          secret("privKey", "Privacy passphrase"),
        ],
      },
      {
        id: "auth-only",
        label: "Authentication only",
        fields: [
          text("username", "Security name"),
          { name: "authProtocol", label: "Authentication", kind: "choice", required: true, choices: ["SHA", "MD5"], maxLength: 8 },
          secret("authKey", "Authentication passphrase"),
        ],
        note: "Readings travel unencrypted. Use it only where the device offers nothing better.",
      },
    ],
  },
  {
    protocol: InfraManagementProtocol.VENYA_AGENT,
    label: "venya executor",
    defaultPort: 0,
    detectedBy: [],
    enrollment: "provider",
    hostIdentity: "none",
    authMethods: [],
    providerNote: "Reached through a venya executor. There is nothing to enter per device: connect this environment to venya (Settings → venya) and its executors become manageable.",
  },
];

const BY_PROTOCOL = new Map(DESCRIPTORS.map((descriptor) => [descriptor.protocol, descriptor]));

export function descriptorFor(protocol: InfraManagementProtocol): CapabilityDescriptor | undefined {
  return BY_PROTOCOL.get(protocol);
}

export function allDescriptors(): readonly CapabilityDescriptor[] {
  return DESCRIPTORS;
}

/**
 * Turns what a person typed into the payload a connector reads —
 * exactly the fields of the chosen method and nothing else. An answer
 * with a field the method does not have is refused rather than stored:
 * the payload is encrypted as a whole, so an unexpected key would be a
 * way to smuggle a setting (a port, a pinned identity) past the checks
 * that own it. Messages name fields, never values.
 */
export function payloadFromAnswer(descriptor: CapabilityDescriptor, methodId: string, values: Record<string, unknown>): Record<string, string> {
  const method = descriptor.authMethods.find((candidate) => candidate.id === methodId);
  if (!method) throw new BadRequestException(`${descriptor.label} has no way of signing in called "${methodId}"`);
  const known = new Set(method.fields.map((field) => field.name));
  const unexpected = Object.keys(values).filter((key) => !known.has(key));
  if (unexpected.length > 0) throw new BadRequestException(`Not part of "${method.label}": ${unexpected.join(", ")}`);

  const payload: Record<string, string> = {};
  for (const field of method.fields) {
    const raw = values[field.name];
    if (raw === undefined || raw === null || raw === "") {
      if (field.required) throw new BadRequestException(`${field.label} is needed`);
      continue;
    }
    if (typeof raw !== "string") throw new BadRequestException(`${field.label} must be text`);
    if (raw.length > field.maxLength) throw new BadRequestException(`${field.label} is longer than ${field.maxLength} characters`);
    // Surrounding whitespace is never meaningful in a name and is how a
    // pasted username stops matching; in a secret it might be, so
    // secrets are stored exactly as given.
    const value = field.kind === "text" ? raw.trim() : raw;
    if (field.required && value.trim() === "") throw new BadRequestException(`${field.label} is needed`);
    if (field.kind === "choice" && !field.choices?.includes(value)) throw new BadRequestException(`${field.label} must be one of: ${field.choices?.join(", ")}`);
    payload[field.name] = value;
  }
  return payload;
}
