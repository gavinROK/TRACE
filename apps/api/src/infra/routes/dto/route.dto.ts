import { IsInt, IsString, Max, MaxLength, Min, MinLength, ValidateIf } from "class-validator";

export class AssignRouteCredentialDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  credentialId!: string;
}

export class ConfirmHostIdentityDto {
  @IsString()
  @MinLength(16)
  @MaxLength(4096)
  fingerprint!: string;
}

export class SetRouteTrustDto {
  /** Days until a person has to renew the route's trust; null for no expiry. */
  @ValidateIf((dto: SetRouteTrustDto) => dto.days !== null)
  @IsInt()
  @Min(1)
  @Max(3650)
  days!: number | null;
}
