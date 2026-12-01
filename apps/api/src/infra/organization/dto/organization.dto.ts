import { EnvironmentRole, OrganizationRole } from "@prisma/client";
import { Type } from "class-transformer";
import { ArrayMaxSize, ArrayUnique, IsArray, IsEmail, IsEnum, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from "class-validator";
import { CLIENT_CAPABILITIES } from "../../authz/permissions";

export class EnvironmentGrantDto {
  @IsString()
  @MaxLength(64)
  environmentId!: string;

  @IsEnum(EnvironmentRole)
  role!: EnvironmentRole;
}

export class InviteMemberDto {
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @IsEnum(OrganizationRole)
  role!: OrganizationRole;

  /** Environment access for a MEMBER. Owners and admins administer every environment and need none. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(64)
  @ValidateNested({ each: true })
  @Type(() => EnvironmentGrantDto)
  grants?: EnvironmentGrantDto[];
}

export class ChangeMemberRoleDto {
  @IsEnum(OrganizationRole)
  role!: OrganizationRole;
}

export class SetEnvironmentRoleDto {
  @IsEnum(EnvironmentRole)
  role!: EnvironmentRole;
}

export class InviteTokenDto {
  /** The invitation's token. Sent in the body, never in an address: addresses are logged. */
  @IsString()
  @MinLength(20)
  @MaxLength(200)
  token!: string;
}

export class AcceptInviteDto extends InviteTokenDto {
  @IsString()
  @MinLength(8)
  @MaxLength(200)
  password!: string;
}

export class CreateApiClientDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  @Matches(/\S/, { message: "name must not be blank" })
  name!: string;

  @IsArray()
  @ArrayMaxSize(64)
  @ArrayUnique()
  @IsString({ each: true })
  environmentIds!: string[];

  @IsArray()
  @ArrayUnique()
  @IsIn(CLIENT_CAPABILITIES as unknown as string[], { each: true })
  capabilities!: string[];

  /** Days until the token stops working. Omit for a token that does not expire. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  expiresInDays?: number;
}
