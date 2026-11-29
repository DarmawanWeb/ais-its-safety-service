import type { Principal } from '@darmawanweb/ais-its-contracts/auth';
import { NotFoundError } from '@darmawanweb/ais-its-nest';
import { bboxOf } from '@darmawanweb/ais-its-nest/http';
import { Injectable } from '@nestjs/common';

import {
  canSeePipeline,
  type SafetyReadScope,
  safetyReadScope,
} from '../../common/tenancy.js';
import { hidePipeline } from '../../domain/safety-state.js';
import {
  type ListVesselStatesQuery,
  VESSEL_STATES_DEFAULT_SINCE_MS,
} from './dto/list-vessel-states.query.js';
import type { SafetyStatsQuery } from './dto/safety-stats.query.js';
import type {
  SafetyStatsRecord,
  VesselStateRecord,
  VesselStateWindow,
} from './vessel-state.js';
import { VesselStatesRepository } from './vessel-states.repository.js';

/** Error code of an unknown vessel safety state. */
export const SAFETY_STATE_NOT_FOUND = 'SAFETY_STATE_NOT_FOUND';

/**
 * Read side of the vessel safety states. Navigational safety is shared
 * across tenants (spec §8.5): every principal with `safety:read` sees every
 * vessel's state, except the identity (id, code, name) and distance of an
 * org-owned pipeline zone, which only that organization and `authority` /
 * `super_admin` see (`null` for everyone else; the EWS status stays shared).
 */
@Injectable()
export class VesselStatesService {
  constructor(private readonly states: VesselStatesRepository) {}

  /**
   * Latest states matching the query, as `principal` may see them; one row
   * more than `limit` is read to tell whether the answer is complete
   * (`truncated`: more states matched, those of the highest MMSIs were left
   * out).
   */
  async list(
    query: ListVesselStatesQuery,
    principal: Principal,
    now: Date = new Date(),
  ): Promise<{ states: VesselStateRecord[]; truncated: boolean }> {
    const scope = safetyReadScope(principal);
    const rows = await this.states.list({
      ...windowOf(query, now),
      ewsStatuses: query.ewsStatus,
      collisionRisks: query.collisionRisk,
      limit: query.limit + 1,
    });
    return {
      states: rows
        .slice(0, query.limit)
        .map((state) => visibleTo(scope, state)),
      truncated: rows.length > query.limit,
    };
  }

  /**
   * Vessels at risk among the states of the window `list` reads, counted in
   * the database (no `limit`). The same for every reader: the states are
   * shared across tenants and the only private part of a state, an org-owned
   * nearest pipeline, is not counted (its EWS status is shared, spec §8.5).
   */
  async stats(
    query: SafetyStatsQuery,
    now: Date = new Date(),
  ): Promise<SafetyStatsRecord> {
    const window = windowOf(query, now);
    const counts = await this.states.countAtRisk(window);
    return { ...counts, since: window.since, at: now };
  }

  /**
   * The state of one vessel, as `principal` may see it.
   *
   * @throws {NotFoundError} `SAFETY_STATE_NOT_FOUND` when the vessel has none.
   */
  async get(mmsi: number, principal: Principal): Promise<VesselStateRecord> {
    const state = await this.states.get(mmsi);
    if (state === undefined) {
      throw new NotFoundError(`No safety state for MMSI ${mmsi}`, {
        code: SAFETY_STATE_NOT_FOUND,
        title: 'Safety state not found',
        extra: { mmsi },
      });
    }
    return visibleTo(safetyReadScope(principal), state);
  }
}

/** The window of a list or stats query: `bbox` and `since` (default: 24 h before `now`). */
function windowOf(
  query: Pick<ListVesselStatesQuery, 'bbox' | 'since'>,
  now: Date,
): VesselStateWindow {
  return {
    bbox: bboxOf(query),
    since:
      query.since === undefined
        ? new Date(now.getTime() - VESSEL_STATES_DEFAULT_SINCE_MS)
        : new Date(query.since),
  };
}

/** The state without an org-owned pipeline the reader may not see (zone id, identity and distance). */
function visibleTo(
  scope: SafetyReadScope,
  state: VesselStateRecord,
): VesselStateRecord {
  return canSeePipeline(scope, state.nearestPipelineOrgId)
    ? state
    : { ...hidePipeline(state), nearestPipeline: null };
}
