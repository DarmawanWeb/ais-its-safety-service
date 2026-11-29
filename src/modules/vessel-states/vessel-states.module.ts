import { Module } from '@nestjs/common';

import { SafetyStatsController } from './safety-stats.controller.js';
import { SafetyStatePublisher } from './safety-state.publisher.js';
import { SAFETY_STATE_LOOKUP, SAFETY_STATE_SINK } from './safety-state.sink.js';
import { SafetyStateWriter } from './safety-state.writer.js';
import { VesselStatesController } from './vessel-states.controller.js';
import { VesselStatesRepository } from './vessel-states.repository.js';
import { VesselStatesService } from './vessel-states.service.js';

/**
 * Vessel safety states: the `vessel_state` table, its writer (producer of the
 * `SAFETY` stream), `GET /safety/vessels[/:mmsi]` and the counts of
 * `GET /safety/stats`.
 */
@Module({
  controllers: [VesselStatesController, SafetyStatsController],
  providers: [
    VesselStatesRepository,
    VesselStatesService,
    SafetyStatePublisher,
    SafetyStateWriter,
    { provide: SAFETY_STATE_SINK, useExisting: SafetyStateWriter },
    { provide: SAFETY_STATE_LOOKUP, useExisting: VesselStatesRepository },
  ],
  exports: [SAFETY_STATE_SINK, SAFETY_STATE_LOOKUP, SafetyStateWriter],
})
export class VesselStatesModule {}
