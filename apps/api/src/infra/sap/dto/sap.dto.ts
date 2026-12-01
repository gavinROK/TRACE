import { InfraManagementProtocol } from "@prisma/client";
import { IsEnum, IsObject, IsOptional, IsString, Matches, MaxLength, MinLength } from "class-validator";

/** A person's answer to the one thing TRACE asked for. Submitted only
 * from a signed-in browser session — the route is not available to an
 * AI or MCP client (see auth/trace-access.guard.ts). */
export class AnswerPromptDto {
  @IsEnum(InfraManagementProtocol)
  protocol!: InfraManagementProtocol;

  /** Which of the protocol's ways of signing in these values are for. */
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  method!: string;

  /** The method's fields, by name. Encrypted on receipt; never echoed,
   * logged or returned. */
  @IsObject()
  values!: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  label?: string;

  /** The identity the person was shown for this host before answering.
   * The credential is presented only to a host that proves this
   * identity. */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9+/]{16,4096}={0,2}$/, { message: "hostIdentity must be the host's public key as TRACE showed it" })
  hostIdentity?: string;
}

export class ProtocolDto {
  @IsEnum(InfraManagementProtocol)
  protocol!: InfraManagementProtocol;
}
