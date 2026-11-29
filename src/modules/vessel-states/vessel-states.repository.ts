import {
  type CollisionRisk,
  CollisionRiskSchema,
  EWS_STATUS,
  type EwsStatus,
  EwsStatusSchema,
} from '@darmawanweb/ais-its-contracts/domain';
import {
  ClosestEncounterSchema,
  type SafetyVesselStateV1,
  SafetyVesselStateV1Schema,
} from '@darmawanweb/ais-its-contracts/events';
import {
  type Database,
  geographyIntersectsBBox,
  InjectDb,
  InjectPool,
  type Pool,
} from '@darmawanweb/ais-its-nest/db';
import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from 'drizzle-orm';
import * as z from 'zod';

import * as schema from '../../db/schema.js';
import {
  type CollisionReset,
  hidePipeline,
  type SafetyStateReport,
  safetyStateMethodIds,
} from '../../domain/safety-state.js';
import type {
  AtRiskCounts,
  VesselStateFilter,
  VesselStateRecord,
  VesselStateWindow,
} from './vessel-state.js';
import type {
  SafetyStateLookup,
  StoredPipelineState,
} from './safety-state.sink.js';

const { vesselState, vessels, zones } = schema;

/** A merged state as stored, with its last publication (result of {@link VesselStatesRepository.upsertReports}). */
export interface StoredSafetyState {
  /**
   * The state as `safety.vessel_state.updated.v1` carries it: shared with
   * every tenant, so the zone and distance of an org-owned pipeline are `null`.
   */
  readonly state: SafetyVesselStateV1;
  /** The last published state, `null` when none was (or it no longer parses). */
  readonly published: SafetyVesselStateV1 | null;
}

/** Row shape of the upsert's `RETURNING` (validated: raw SQL is not typed by drizzle). */
const ReturnedRowSchema = z.object({
  mmsi: z.number().int(),
  evaluated_at: z.date(),
  ews_status: EwsStatusSchema,
  pipeline_dist_m: z.number().nullable(),
  nearest_pipeline_zone_id: z.string().nullable(),
  nearest_pipeline_org_id: z.string().nullable(),
  ews_evaluated_at: z.date().nullable(),
  collision_risk: CollisionRiskSchema,
  closest_encounter: ClosestEncounterSchema.nullable(),
  collision_evaluated_at: z.date().nullable(),
  published_state: z.unknown(),
});

/** "This report carries the part and it is not older than the stored one." */
const newerPart = (part: 'ews' | 'collision'): string =>
  `(EXCLUDED.${part}_evaluated_at IS NOT NULL AND (s.${part}_evaluated_at IS NULL OR EXCLUDED.${part}_evaluated_at >= s.${part}_evaluated_at))`;

const newerPosition = 'EXCLUDED.time > s.time';

const pick = (column: string, condition: string): string =>
  `${column} = CASE WHEN ${condition} THEN EXCLUDED.${column} ELSE s.${column} END`;

/** What the writes return of a stored row ({@link ReturnedRowSchema}). */
const RETURNED_COLUMNS = `s.mmsi, s.evaluated_at, s.ews_status, s.pipeline_dist_m, s.nearest_pipeline_zone_id,
  s.nearest_pipeline_org_id, s.ews_evaluated_at, s.collision_risk, s.closest_encounter, s.collision_evaluated_at,
  s.published_state`;

/**
 * Batched upsert of detector reports. Each report carries the latest
 * kinematics and optionally the EWS and/or collision part; every part only
 * replaces the stored one when it is not older, so reports of separately
 * deployed detectors merge in the row. Parameters are bound arrays
 * (`unnest`), one statement per batch.
 */
const UPSERT_REPORTS_SQL = `
INSERT INTO vessel_state AS s (
  mmsi, time, geom, sog, cog, hdg, navstatus, pred_navstatus,
  ews_status, pipeline_dist_m, nearest_pipeline_zone_id, nearest_pipeline_org_id, ews_evaluated_at,
  collision_risk, closest_encounter, collision_evaluated_at, evaluated_at)
SELECT r.mmsi, r.time, ST_SetSRID(ST_MakePoint(r.lon, r.lat), 4326)::geography,
  r.sog, r.cog, r.hdg, r.navstatus, r.pred_navstatus,
  COALESCE(r.ews_status, 3), r.pipeline_dist_m, r.zone_id, r.zone_org_id, r.ews_at,
  COALESCE(r.collision_risk, 'none'),
  CASE WHEN r.other_mmsi IS NULL THEN NULL
       ELSE jsonb_build_object('otherMmsi', r.other_mmsi, 'cpaNm', r.cpa_nm, 'tcpaMin', r.tcpa_min) END,
  r.collision_at,
  GREATEST(r.time, r.ews_at, r.collision_at)
FROM unnest($1::integer[], $2::timestamptz[], $3::float8[], $4::float8[], $5::float8[],
            $6::float8[], $7::float8[], $8::smallint[], $9::smallint[], $10::smallint[],
            $11::float8[], $12::uuid[], $13::timestamptz[], $14::text[], $15::integer[],
            $16::float8[], $17::float8[], $18::timestamptz[], $19::uuid[])
  AS r(mmsi, time, lon, lat, sog, cog, hdg, navstatus, pred_navstatus, ews_status,
       pipeline_dist_m, zone_id, ews_at, collision_risk, other_mmsi,
       cpa_nm, tcpa_min, collision_at, zone_org_id)
ON CONFLICT (mmsi) DO UPDATE SET
  time = GREATEST(s.time, EXCLUDED.time),
  ${['geom', 'sog', 'cog', 'hdg', 'navstatus', 'pred_navstatus'].map((column) => pick(column, newerPosition)).join(',\n  ')},
  ${['ews_status', 'pipeline_dist_m', 'nearest_pipeline_zone_id', 'nearest_pipeline_org_id'].map((column) => pick(column, newerPart('ews'))).join(',\n  ')},
  ews_evaluated_at = GREATEST(s.ews_evaluated_at, EXCLUDED.ews_evaluated_at),
  ${['collision_risk', 'closest_encounter'].map((column) => pick(column, newerPart('collision'))).join(',\n  ')},
  collision_evaluated_at = GREATEST(s.collision_evaluated_at, EXCLUDED.collision_evaluated_at),
  evaluated_at = GREATEST(s.evaluated_at, EXCLUDED.evaluated_at),
  updated_at = now()
RETURNING ${RETURNED_COLUMNS}`;

/**
 * Batched {@link CollisionReset}s: the collision part falls back to `none`
 * without a closest encounter where the stored part is not newer than the
 * reset (the upsert's rule: the newest part wins) and not already `none`.
 * Only existing rows change (a reset carries no kinematics); the changed
 * rows are returned like the upsert's, to be published.
 */
const RESET_COLLISION_SQL = `
UPDATE vessel_state AS s SET
  collision_risk = 'none',
  closest_encounter = NULL,
  collision_evaluated_at = r.at,
  evaluated_at = GREATEST(s.evaluated_at, r.at),
  updated_at = now()
FROM unnest($1::integer[], $2::timestamptz[]) AS r(mmsi, at)
WHERE s.mmsi = r.mmsi
  AND (s.collision_risk <> 'none' OR s.closest_encounter IS NOT NULL)
  AND (s.collision_evaluated_at IS NULL OR s.collision_evaluated_at <= r.at)
RETURNING ${RETURNED_COLUMNS}`;

/** The alerting EWS codes as SQL literals. */
const DANGER = sql.raw(String(EWS_STATUS.DANGER));
const WARNING = sql.raw(String(EWS_STATUS.WARNING));

/**
 * The states `GET /safety/stats` counts: an alerting EWS status (danger,
 * warning) or collision band (high, medium, the bands that raise alerts).
 * Literal constants, not bound parameters, so the planner proves the
 * predicate of the partial index `vessel_state_at_risk_idx`
 * (`ews_status <> 3 OR collision_risk <> 'none'`, migration 0001) under any
 * plan: the count reads the few vessels at risk, not every state.
 */
const ALERTING = sql`(${vesselState.ewsStatus} IN (${DANGER}, ${WARNING}) OR ${vesselState.collisionRisk} IN ('high', 'medium'))`;

/** `count(*)` of the rows meeting `condition`, as a JS number. */
const countWhere = (condition: SQL) =>
  sql<number>`(count(*) FILTER (WHERE ${condition}))::integer`;

/** Records the last published state of each vessel (never moves it back in time). */
const MARK_PUBLISHED_SQL = `
UPDATE vessel_state AS s
SET published_state = v.state, published_at = v.at
FROM unnest($1::integer[], $2::jsonb[], $3::timestamptz[]) AS v(mmsi, state, at)
WHERE s.mmsi = v.mmsi AND (s.published_at IS NULL OR s.published_at <= v.at)`;

/** `vessel_state`: batched writes of the detectors' reports and the REST reads. */
@Injectable()
export class VesselStatesRepository implements SafetyStateLookup {
  constructor(
    @InjectPool() private readonly pool: Pool,
    @InjectDb() private readonly db: Database<typeof schema>,
  ) {}

  /**
   * Upserts one report per vessel (callers merge reports of one vessel
   * first) and returns the merged states with their last publication.
   */
  async upsertReports(
    reports: readonly SafetyStateReport[],
  ): Promise<StoredSafetyState[]> {
    if (reports.length === 0) return [];
    const column = <T>(read: (report: SafetyStateReport) => T): T[] =>
      reports.map(read);
    const result = await this.pool.query(UPSERT_REPORTS_SQL, [
      column((r) => r.mmsi),
      column((r) => r.kinematics.time),
      column((r) => r.kinematics.lon),
      column((r) => r.kinematics.lat),
      column((r) => r.kinematics.sog),
      column((r) => r.kinematics.cog),
      column((r) => r.kinematics.hdg),
      column((r) => r.kinematics.navstatus),
      column((r) => r.kinematics.predictedNavstatus),
      column((r) => r.ews?.ewsStatus ?? null),
      column((r) => r.ews?.pipelineDistanceM ?? null),
      column((r) => r.ews?.nearestPipelineZoneId ?? null),
      column((r) => r.ews?.evaluatedAt ?? null),
      column((r) => r.collision?.collisionRisk ?? null),
      column((r) => r.collision?.closestEncounter?.otherMmsi ?? null),
      column((r) => r.collision?.closestEncounter?.cpaNm ?? null),
      column((r) => r.collision?.closestEncounter?.tcpaMin ?? null),
      column((r) => r.collision?.evaluatedAt ?? null),
      column((r) => r.ews?.nearestPipelineOrgId ?? null),
    ]);
    return result.rows.map(storedStateOf);
  }

  /**
   * Applies collision resets (one per vessel, see {@link CollisionReset}) and
   * returns the states they changed with their last publication; a vessel
   * whose stored collision part is newer, already `none`, or that has no
   * stored state is left alone.
   */
  async resetCollision(
    resets: readonly CollisionReset[],
  ): Promise<StoredSafetyState[]> {
    if (resets.length === 0) return [];
    const result = await this.pool.query(RESET_COLLISION_SQL, [
      resets.map((reset) => reset.mmsi),
      resets.map((reset) => reset.evaluatedAt),
    ]);
    return result.rows.map(storedStateOf);
  }

  /**
   * The stored states whose nearest pipeline is one of `zoneIds`, with
   * their kinematics ({@link SafetyStateLookup}; the partial index
   * `vessel_state_pipeline_idx` of migration 0004 finds them).
   */
  async pipelineStates(
    zoneIds: readonly string[],
  ): Promise<StoredPipelineState[]> {
    if (zoneIds.length === 0) return [];
    const rows = await this.db
      .select({
        mmsi: vesselState.mmsi,
        time: vesselState.time,
        lat: sql<number>`ST_Y(${vesselState.geom}::geometry)`,
        lon: sql<number>`ST_X(${vesselState.geom}::geometry)`,
        sog: vesselState.sog,
        cog: vesselState.cog,
        hdg: vesselState.hdg,
        navstatus: vesselState.navstatus,
        predNavstatus: vesselState.predNavstatus,
        ewsEvaluatedAt: vesselState.ewsEvaluatedAt,
      })
      .from(vesselState)
      .where(inArray(vesselState.nearestPipelineZoneId, [...zoneIds]));
    return rows.map((row) => ({
      mmsi: row.mmsi,
      kinematics: {
        time: row.time,
        lat: row.lat,
        lon: row.lon,
        sog: row.sog,
        cog: row.cog,
        hdg: row.hdg,
        navstatus: row.navstatus,
        predictedNavstatus: row.predNavstatus === 1 ? 1 : 0,
      },
      ewsEvaluatedAt: row.ewsEvaluatedAt ?? row.time,
    }));
  }

  /** The distinct nearest pipelines of the stored states ({@link SafetyStateLookup}). */
  async pipelineZonesInUse(): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ zoneId: vesselState.nearestPipelineZoneId })
      .from(vesselState)
      .where(isNotNull(vesselState.nearestPipelineZoneId));
    return rows.flatMap((row) => (row.zoneId === null ? [] : [row.zoneId]));
  }

  /** Stores the states just published (heartbeat and change detection). */
  async markPublished(states: readonly SafetyVesselStateV1[]): Promise<void> {
    if (states.length === 0) return;
    await this.pool.query(MARK_PUBLISHED_SQL, [
      states.map((state) => state.mmsi),
      states.map((state) => JSON.stringify(state)),
      states.map((state) => state.time),
    ]);
  }

  /** Latest states matching `filter`, ordered by MMSI. */
  async list(filter: VesselStateFilter): Promise<VesselStateRecord[]> {
    const conditions = windowConditions(filter);
    if (filter.ewsStatuses !== undefined)
      conditions.push(inArray(vesselState.ewsStatus, [...filter.ewsStatuses]));
    if (filter.collisionRisks !== undefined)
      conditions.push(
        inArray(vesselState.collisionRisk, [...filter.collisionRisks]),
      );
    const rows = await this.selectStates()
      .where(and(...conditions))
      .orderBy(asc(vesselState.mmsi))
      .limit(filter.limit);
    return rows.map(toRecord);
  }

  /**
   * Vessels of `window` per alerting EWS status and collision band, counted
   * in one statement over the partial index of the states at risk (a vessel
   * counts in both groups when both apply).
   */
  async countAtRisk(window: VesselStateWindow): Promise<AtRiskCounts> {
    // An aggregate without GROUP BY returns exactly one row.
    const [row] = await this.countAtRiskQuery(window);
    return {
      ews: { danger: row?.ewsDanger ?? 0, warning: row?.ewsWarning ?? 0 },
      collision: {
        high: row?.collisionHigh ?? 0,
        medium: row?.collisionMedium ?? 0,
      },
    };
  }

  /** The statement of {@link countAtRisk} (also checked for its plan by the integration tests). */
  countAtRiskQuery(window: VesselStateWindow) {
    return this.db
      .select({
        ewsDanger: countWhere(sql`${vesselState.ewsStatus} = ${DANGER}`),
        ewsWarning: countWhere(sql`${vesselState.ewsStatus} = ${WARNING}`),
        collisionHigh: countWhere(sql`${vesselState.collisionRisk} = 'high'`),
        collisionMedium: countWhere(
          sql`${vesselState.collisionRisk} = 'medium'`,
        ),
      })
      .from(vesselState)
      .where(and(...windowConditions(window), ALERTING));
  }

  /** The state of one vessel. */
  async get(mmsi: number): Promise<VesselStateRecord | undefined> {
    const [row] = await this.selectStates()
      .where(eq(vesselState.mmsi, mmsi))
      .limit(1);
    return row === undefined ? undefined : toRecord(row);
  }

  private selectStates() {
    return (
      this.db
        .select({
          mmsi: vesselState.mmsi,
          evaluatedAt: vesselState.evaluatedAt,
          positionTime: vesselState.time,
          lat: sql<number>`ST_Y(${vesselState.geom}::geometry)`,
          lon: sql<number>`ST_X(${vesselState.geom}::geometry)`,
          sog: vesselState.sog,
          cog: vesselState.cog,
          hdg: vesselState.hdg,
          navstatus: vesselState.navstatus,
          predNavstatus: vesselState.predNavstatus,
          ewsStatus: vesselState.ewsStatus,
          pipelineDistM: vesselState.pipelineDistM,
          nearestPipelineZoneId: vesselState.nearestPipelineZoneId,
          nearestPipelineOrgId: vesselState.nearestPipelineOrgId,
          ewsEvaluatedAt: vesselState.ewsEvaluatedAt,
          collisionRisk: vesselState.collisionRisk,
          closestEncounter: vesselState.closestEncounter,
          collisionEvaluatedAt: vesselState.collisionEvaluatedAt,
          updatedAt: vesselState.updatedAt,
          vesselId: vessels.id,
          vesselName: vessels.name,
          vesselTypeCode: vessels.typeCode,
          pipelineCode: zones.code,
          pipelineName: zones.name,
        })
        .from(vesselState)
        .leftJoin(
          vessels,
          and(eq(vessels.mmsi, vesselState.mmsi), isNull(vessels.deletedAt)),
        )
        // The zone the state refers to, also when it was deleted since (until the
        // vessel's next evaluation the state still names it).
        .leftJoin(zones, eq(zones.id, vesselState.nearestPipelineZoneId))
        .$dynamic()
    );
  }
}

/** A row returned by a write, as `SAFETY` carries it, with its last publication. */
function storedStateOf(raw: unknown): StoredSafetyState {
  const row = ReturnedRowSchema.parse(raw);
  const published = SafetyVesselStateV1Schema.safeParse(row.published_state);
  const state: SafetyVesselStateV1 = {
    mmsi: row.mmsi,
    time: row.evaluated_at.toISOString(),
    ewsStatus: row.ews_status,
    pipelineDistanceM: row.pipeline_dist_m,
    nearestPipelineZoneId: row.nearest_pipeline_zone_id,
    collisionRisk: row.collision_risk,
    closestEncounter: row.closest_encounter,
    methodIds: safetyStateMethodIds({
      ews: row.ews_evaluated_at !== null,
      collision: row.collision_evaluated_at !== null,
    }),
  };
  return {
    // SAFETY is shared with every tenant: org-owned pipelines stay private (spec §8.5).
    state: row.nearest_pipeline_org_id === null ? state : hidePipeline(state),
    published: published.success ? published.data : null,
  };
}

/** Conditions of a {@link VesselStateWindow}: the same vessels for the list and the counts. */
function windowConditions(window: VesselStateWindow): SQL[] {
  const conditions: SQL[] = [gte(vesselState.time, window.since)];
  if (window.bbox !== undefined)
    conditions.push(geographyIntersectsBBox(vesselState.geom, window.bbox));
  return conditions;
}

type SelectedState = Awaited<
  ReturnType<ReturnType<VesselStatesRepository['selectStates']>['execute']>
>[number];

function toRecord(row: SelectedState): VesselStateRecord {
  return {
    mmsi: row.mmsi,
    evaluatedAt: row.evaluatedAt,
    position: {
      time: row.positionTime,
      lat: row.lat,
      lon: row.lon,
      sog: row.sog,
      cog: row.cog,
      hdg: row.hdg,
      navstatus: row.navstatus,
      predictedNavstatus: row.predNavstatus === 1 ? 1 : 0,
    },
    // The CHECK constraints guarantee the codes; parse instead of asserting.
    ewsStatus: EwsStatusSchema.parse(row.ewsStatus) satisfies EwsStatus,
    pipelineDistanceM: row.pipelineDistM,
    nearestPipelineZoneId: row.nearestPipelineZoneId,
    nearestPipeline:
      row.nearestPipelineZoneId === null ||
      row.pipelineCode === null ||
      row.pipelineName === null
        ? null
        : {
            id: row.nearestPipelineZoneId,
            code: row.pipelineCode,
            name: row.pipelineName,
          },
    nearestPipelineOrgId: row.nearestPipelineOrgId,
    collisionRisk: row.collisionRisk satisfies CollisionRisk,
    closestEncounter: row.closestEncounter,
    methodIds: safetyStateMethodIds({
      ews: row.ewsEvaluatedAt !== null,
      collision: row.collisionEvaluatedAt !== null,
    }),
    vessel:
      row.vesselId === null || row.vesselName === null
        ? null
        : {
            id: row.vesselId,
            name: row.vesselName,
            typeCode: row.vesselTypeCode,
          },
    updatedAt: row.updatedAt,
  };
}
