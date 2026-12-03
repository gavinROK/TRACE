import { IsObject, IsString, MinLength } from "class-validator";

export class AddTopologyLinkDto {
  /** The device nearer the rest of the network. */
  @IsString()
  @MinLength(1)
  fromDeviceId!: string;

  /** The device that reaches the network through it. */
  @IsString()
  @MinLength(1)
  toDeviceId!: string;
}

export class PlaceDevicesDto {
  /** Device id → `{ x, y }` to put it there, or `null` to give it back to the automatic layout. Checked in the service. */
  @IsObject()
  positions!: Record<string, unknown>;
}
