import { MetricsService } from '@darmawanweb/ais-its-nest/metrics';

import { SafetyMetrics } from '../../common/safety.metrics.js';
import type {
  CollisionReset,
  SafetyStateReport,
} from '../../domain/safety-state.js';
import type {
  EncounterSample,
  EncounterSink,
} from '../../modules/encounters/encounter.js';
import type {
  SafetyStateLookup,
  SafetyStateSink,
  StoredPipelineState,
} from '../../modules/vessel-states/safety-state.sink.js';

/** Records the detectors' state reports and collision resets (unit tests). */
export class RecordingStateSink implements SafetyStateSink {
  readonly reports: SafetyStateReport[] = [];
  readonly resets: CollisionReset[] = [];

  report(report: SafetyStateReport): void {
    this.reports.push(report);
  }

  resetCollision(reset: CollisionReset): void {
    this.resets.push(reset);
  }

  /** The latest report of a vessel. */
  last(mmsi: number): SafetyStateReport | undefined {
    return this.reports.filter((report) => report.mmsi === mmsi).at(-1);
  }

  /** Reports of a vessel. */
  of(mmsi: number): SafetyStateReport[] {
    return this.reports.filter((report) => report.mmsi === mmsi);
  }
}

/**
 * The stored states as the writer would keep them from a sink's reports
 * (the newest EWS part of each vessel, ties to the later report), read like
 * `vessel_state` by the EWS re-assessment (unit tests).
 */
export class StoredStatesFake implements SafetyStateLookup {
  constructor(private readonly sink: RecordingStateSink) {}

  private latest(): StoredPipelineState[] {
    const byMmsi = new Map<
      number,
      { state: StoredPipelineState; zoneId: string | null }
    >();
    for (const report of this.sink.reports) {
      if (report.ews === undefined) continue;
      const stored = byMmsi.get(report.mmsi);
      if (
        stored !== undefined &&
        stored.state.ewsEvaluatedAt.getTime() > report.ews.evaluatedAt.getTime()
      )
        continue;
      byMmsi.set(report.mmsi, {
        state: {
          mmsi: report.mmsi,
          kinematics: report.kinematics,
          ewsEvaluatedAt: report.ews.evaluatedAt,
        },
        zoneId: report.ews.nearestPipelineZoneId,
      });
    }
    this.zones = new Map(
      [...byMmsi.values()].map(({ state, zoneId }) => [state.mmsi, zoneId]),
    );
    return [...byMmsi.values()].map(({ state }) => state);
  }

  private zones = new Map<number, string | null>();

  pipelineStates(
    zoneIds: readonly string[],
  ): Promise<readonly StoredPipelineState[]> {
    const states = this.latest();
    return Promise.resolve(
      states.filter((state) => {
        const zoneId = this.zones.get(state.mmsi);
        return (
          zoneId !== undefined && zoneId !== null && zoneIds.includes(zoneId)
        );
      }),
    );
  }

  pipelineZonesInUse(): Promise<readonly string[]> {
    this.latest();
    return Promise.resolve([
      ...new Set(
        [...this.zones.values()].filter((id): id is string => id !== null),
      ),
    ]);
  }
}

/** Records the collision detector's encounter samples (unit tests). */
export class RecordingEncounterSink implements EncounterSink {
  readonly samples: EncounterSample[] = [];

  record(samples: readonly EncounterSample[]): Promise<void> {
    this.samples.push(...samples);
    return Promise.resolve();
  }
}

/** Service metrics on a private registry. */
export function testMetrics(): SafetyMetrics {
  return new SafetyMetrics(new MetricsService());
}
