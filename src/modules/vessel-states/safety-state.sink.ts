import type {
  CollisionReset,
  SafetyStateReport,
  VesselKinematics,
} from '../../domain/safety-state.js';

/**
 * Where detectors report their part of a vessel's safety state. The
 * production sink ({@link SafetyStateWriter}) merges, stores and publishes the
 * reports in the background; unit tests pass a recording fake.
 */
export interface SafetyStateSink {
  /** Queues a report; never throws and never waits for I/O. */
  report(report: SafetyStateReport): void;
  /**
   * Queues the fall-back of a vessel's stored collision part to `none`
   * (merged with the vessel's reports, newest part wins); never throws and
   * never waits for I/O.
   */
  resetCollision(reset: CollisionReset): void;
}

/** Injection token of the {@link SafetyStateSink}. */
export const SAFETY_STATE_SINK = 'SAFETY_STATE_SINK';

/** A stored state whose EWS part names a pipeline ({@link SafetyStateLookup}). */
export interface StoredPipelineState {
  readonly mmsi: number;
  /** The stored kinematics (the vessel's last position). */
  readonly kinematics: VesselKinematics;
  /** Event time of the stored EWS part. */
  readonly ewsEvaluatedAt: Date;
}

/**
 * Reads the stored states that refer to pipeline zones, so that the EWS
 * detector re-assesses vessels whose nearest pipeline was deleted, changed
 * or became private while they report nothing (their state would otherwise
 * keep naming a pipeline that no longer applies).
 */
export interface SafetyStateLookup {
  /** States whose `nearestPipelineZoneId` is one of `zoneIds`. */
  pipelineStates(
    zoneIds: readonly string[],
  ): Promise<readonly StoredPipelineState[]>;
  /** The distinct `nearestPipelineZoneId`s of the stored states. */
  pipelineZonesInUse(): Promise<readonly string[]>;
}

/** Injection token of the {@link SafetyStateLookup}. */
export const SAFETY_STATE_LOOKUP = 'SAFETY_STATE_LOOKUP';
