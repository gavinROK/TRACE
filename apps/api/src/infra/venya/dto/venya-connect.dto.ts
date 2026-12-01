import { IsBoolean, IsOptional, IsString, MaxLength, MinLength } from "class-validator";

/** Either `useLocalCliSession: true` (TRACE reads the session `venya
 * login` left on its own machine — no token ever passes through the
 * browser), or an explicit `serverUrl` + `accessToken`. */
export class VenyaConnectDto {
  @IsOptional()
  @IsBoolean()
  useLocalCliSession?: boolean;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(2048)
  serverUrl?: string;

  /** A human-FIDO2-authorized venya access token. Encrypted at rest
   * immediately; never echoed back by any endpoint. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(4096)
  accessToken?: string;

  /** Path (on the TRACE server) to the venya CA certificate, for a core
   * using its own private CA. */
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  caCertPath?: string;
}
