import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from "class-validator";
import { CLIENT_CAPABILITIES } from "../../authz/permissions";

export const MCP_CLIENT_TYPES = ["claude-desktop", "claude-code", "other"] as const;
export type McpClientType = (typeof MCP_CLIENT_TYPES)[number];

export class CreateMcpConnectionDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  @Matches(/\S/, { message: "name must not be blank" })
  name!: string;

  @IsIn(MCP_CLIENT_TYPES as unknown as string[])
  clientType!: McpClientType;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(64)
  @ArrayUnique()
  @IsString({ each: true })
  environmentIds!: string[];

  /** What it may do. Left out: read only. */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(CLIENT_CAPABILITIES as unknown as string[], { each: true })
  capabilities?: string[];

  /** Days its access lasts once connected. Left out: 90. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  expiresInDays?: number;
}

export class EnrollDto {
  /** The setup code. In the body, never in an address: addresses are logged. */
  @IsString()
  @MinLength(20)
  @MaxLength(200)
  code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  bridgeVersion?: string;
}
