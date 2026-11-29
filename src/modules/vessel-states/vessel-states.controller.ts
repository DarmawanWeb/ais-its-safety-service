import {
  CurrentPrincipal,
  type Principal,
  RequirePermissions,
} from '@darmawanweb/ais-its-nest/auth';
import { MmsiParam } from '@darmawanweb/ais-its-nest/http';
import { Controller, Get, Query, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';

import { TRUNCATED_HEADER } from '../../cors.js';

import { ListVesselStatesQuery } from './dto/list-vessel-states.query.js';
import { SafetyVesselStateDto } from './dto/vessel-state.dto.js';
import { VesselStatesService } from './vessel-states.service.js';

@ApiTags('vessels')
@Controller('safety/vessels')
export class VesselStatesController {
  constructor(private readonly states: VesselStatesService) {}

  @Get()
  @RequirePermissions('safety:read')
  @ApiOperation({
    summary: 'Latest safety states of the vessels in a viewport',
    description:
      'Initial state of the live map (spec §9): latest EWS status, collision risk and closest encounter per vessel, ordered by MMSI, at most `limit` vessels with a position since `since`, with the vessel’s fleet identity and the nearest pipeline’s code and name. When more states match than `limit`, those of the highest MMSIs are left out and the response carries `X-Truncated: true`: narrow `bbox`, `since` or the filters, or raise `limit` (≤ 10 000). Shared across tenants (spec §8.5), except the nearest pipeline when it is a zone private to another organization: `nearestPipelineZoneId`, `nearestPipeline` and `pipelineDistanceM` are then `null` (authority and super_admin see every zone).',
  })
  @ApiOkResponse({
    type: [SafetyVesselStateDto],
    headers: {
      [TRUNCATED_HEADER]: {
        description:
          '`true` when more vessel states matched than `limit` (those of the highest MMSIs were left out), else `false`',
        schema: { type: 'string', enum: ['true', 'false'] },
      },
    },
  })
  async list(
    @Query() query: ListVesselStatesQuery,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<SafetyVesselStateDto[]> {
    const { states, truncated } = await this.states.list(query, principal);
    reply.header(TRUNCATED_HEADER, String(truncated));
    return states.map((state) => new SafetyVesselStateDto(state));
  }

  @Get(':mmsi')
  @RequirePermissions('safety:read')
  @ApiOperation({
    summary: 'Latest safety state of one vessel',
    description:
      'Same visibility as the list: the nearest pipeline (id, identity, distance) is `null` when it is a zone private to another organization.',
  })
  @ApiOkResponse({ type: SafetyVesselStateDto })
  async get(
    @MmsiParam() mmsi: number,
    @CurrentPrincipal() principal: Principal,
  ): Promise<SafetyVesselStateDto> {
    return new SafetyVesselStateDto(await this.states.get(mmsi, principal));
  }
}
