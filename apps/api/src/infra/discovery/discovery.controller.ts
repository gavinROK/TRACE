import { Body, Controller, Get, Inject, Param, Post, Req, UseGuards } from "@nestjs/common";
import { IsOptional, IsString, Matches, MinLength } from "class-validator";
import { AgentRoute } from "../auth/agent-route.decorator";
import { InfraAuthenticatedRequest, TraceAccessGuard } from "../auth/trace-access.guard";
import { DiscoveryScanService } from "./discovery-scan.service";
import { ImportCandidateDto } from "./dto/import-candidate.dto";
import { NetworkDiscoveryService } from "./network-discovery.service";
import { ProxmoxDiscoveryService } from "./proxmox-discovery.service";
import { Requires } from "../authz/requires.decorator";
import { Counts } from "../plan/counts.decorator";

class PingDto {
  @IsString()
  @Matches(/^(\d{1,3}\.){3}\d{1,3}$/)
  ip!: string;
}

class NmapSweepDto {
  @IsString()
  @MinLength(1)
  cidr!: string;
}

class ScanSubnetDto {
  /** The subnet to scan, already shown to and confirmed by the
   * operator on the frontend — this field is how that authorization is
   * actually transmitted; omit to use the machine's own detected
   * subnet. */
  @IsOptional()
  @IsString()
  cidr?: string;
}

@UseGuards(TraceAccessGuard)
@Controller("infra/environments/:environmentId/discovery")
export class DiscoveryController {
  constructor(
    @Inject(NetworkDiscoveryService) private readonly networkDiscovery: NetworkDiscoveryService,
    @Inject(ProxmoxDiscoveryService) private readonly proxmoxDiscovery: ProxmoxDiscoveryService,
    @Inject(DiscoveryScanService) private readonly discoveryScan: DiscoveryScanService,
  ) {}

  @Requires("discovery.run")
  @Get("local-network")
  detectLocalNetwork() {
    return this.discoveryScan.detectLocalNetwork();
  }

  @Requires("discovery.run")
  @AgentRoute("probes")
  @Post("scan")
  scanSubnet(@Req() req: InfraAuthenticatedRequest, @Param("environmentId") environmentId: string, @Body() dto: ScanSubnetDto) {
    return this.discoveryScan.scanSubnet(environmentId, dto.cidr, req.actor);
  }

  @Requires("device.manage")
  @Counts("devices")
  @Post("import")
  importCandidate(
    @Req() req: InfraAuthenticatedRequest,
    @Param("environmentId") environmentId: string,
    @Body() dto: ImportCandidateDto,
  ) {
    return this.discoveryScan.importCandidate(environmentId, req.actor, dto);
  }

  @Requires("discovery.run")
  @Get("interfaces")
  interfaces() {
    return this.networkDiscovery.listLocalInterfaces();
  }

  @Requires("discovery.run")
  @Get("arp")
  arp() {
    return this.networkDiscovery.listArpNeighbors();
  }

  @Requires("discovery.run")
  @Post("ping")
  async ping(@Body() dto: PingDto) {
    await this.discoveryScan.assertAuthorizedTarget(dto.ip);
    return { ip: dto.ip, reachable: await this.networkDiscovery.checkReachability(dto.ip) };
  }

  @Requires("discovery.run")
  @Post("nmap")
  async nmap(@Body() dto: NmapSweepDto) {
    this.discoveryScan.assertAuthorizedRange(dto.cidr);
    return { cidr: dto.cidr, hosts: await this.networkDiscovery.runNmapPingSweep(dto.cidr) };
  }

  @Requires("device.manage")
  @Counts("devices")
  @Post("proxmox/:hypervisorDeviceId")
  proxmox(
    @Req() req: InfraAuthenticatedRequest,
    @Param("environmentId") environmentId: string,
    @Param("hypervisorDeviceId") hypervisorDeviceId: string,
  ) {
    return this.proxmoxDiscovery.discoverFromHypervisor(environmentId, req.actor, hypervisorDeviceId);
  }
}
