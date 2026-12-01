import { Body, Controller, Get, HttpCode, Inject, Post, Res, UseGuards } from "@nestjs/common";
import { Throttle, ThrottlerGuard } from "@nestjs/throttler";
import type { Response } from "express";
import { BridgeArtifactService } from "./bridge-artifact.service";
import { EnrollDto } from "./dto/mcp.dto";
import { McpConnectionsService } from "./mcp-connections.service";

/** Guessing a 256-bit code is not a risk; this only keeps the route from being used to load the server. */
const ENROLL_LIMIT = { default: { limit: 20, ttl: 60_000 } };

/**
 * The three things a computer needs before it holds any access to
 * TRACE: the installer, the bridge, and the exchange of a setup code.
 *
 * None of them is behind a session, on purpose — there is no session
 * yet. The installer and the bridge are this project's own open source
 * and contain nothing about this installation. The exchange accepts
 * only a setup code: single use, fifteen minutes, made by someone who
 * administers the organization (see McpConnectionsService).
 */
@UseGuards(ThrottlerGuard)
@Controller("infra/mcp")
export class McpPublicController {
  constructor(
    @Inject(BridgeArtifactService) private readonly artifact: BridgeArtifactService,
    @Inject(McpConnectionsService) private readonly connections: McpConnectionsService,
  ) {}

  @Get("install.sh")
  installer(@Res() res: Response): void {
    const body = this.artifact.installer();
    res.set({ "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).send(body);
  }

  @Get("bridge.cjs")
  bridge(@Res() res: Response): void {
    const { manifest, body } = this.artifact.bridge();
    res
      .set({
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Trace-Bridge-Version": manifest.version,
        "X-Trace-Bridge-Sha256": manifest.sha256,
      })
      .send(body);
  }

  @Get("bridge.json")
  manifest() {
    return this.artifact.bridge().manifest;
  }

  @Throttle(ENROLL_LIMIT)
  @Post("enroll")
  @HttpCode(200)
  enroll(@Body() dto: EnrollDto) {
    return this.connections.enroll(dto.code, dto.bridgeVersion);
  }
}
