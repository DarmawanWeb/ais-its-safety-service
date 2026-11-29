import {
  type AlertResolvedV1,
  EVENT_TYPES,
  subjects,
} from '@darmawanweb/ais-its-contracts/events';
import {
  destinationPoint,
  DetectorRegistry,
  makeTestZone,
  toPositionPayload,
  type VesselPosition,
  VesselStateStore,
  ZoneIndex,
} from '@darmawanweb/ais-its-nest/analytics';
import { type Database, DRIZZLE_DB } from '@darmawanweb/ais-its-nest/db';
import { EventPublisher } from '@darmawanweb/ais-its-nest/nats';
import { uniqueName, waitFor } from '@darmawanweb/ais-its-nest/testing';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import * as schema from '../src/db/schema.js';
import { alertEnvelopes, alertTypes } from './support/alerts.js';
import { startTcpProxy, type TcpProxy } from './support/tcp-proxy.js';
import { startTestService, type TestService } from './support/test-service.js';

const RAISED = EVENT_TYPES.ALERT_RAISED;
const RESOLVED = EVENT_TYPES.ALERT_RESOLVED;

/** A pipeline along `lon` (0.1° long), away from the other test files. */
function pipelineAt(lon: number, code: string) {
  return makeTestZone({
    kind: 'pipeline',
    code,
    name: `HA pipeline ${code}`,
    bufferM: 1750,
    geometry: {
      type: 'LineString',
      coordinates: [
        [lon, -3.55],
        [lon, -3.45],
      ],
    },
  });
}

/** A report 1 km east of the pipeline (EWS warning distance when anchored). */
function position(
  lon: number,
  mmsi: number,
  time: Date,
  anchored: boolean,
): VesselPosition {
  const at = destinationPoint({ lat: -3.5, lon }, 90, 1000);
  return {
    mmsi,
    time,
    source: 'primary',
    lat: at.lat,
    lon: at.lon,
    sog: anchored ? 0.1 : 7,
    cog: anchored ? 0 : 90,
    hdg: 511,
    navstatus: anchored ? 1 : 0,
    predictedNavstatus: anchored ? 1 : 0,
    coastDistanceM: null,
    previous: null,
  };
}

async function publish(service: TestService, input: VesselPosition) {
  const { ack } = await service.app
    .get(EventPublisher)
    .publishEvent(EVENT_TYPES.AIS_POSITION_RECORDED, toPositionPayload(input));
  return ack;
}

async function metric(
  service: TestService,
  name: string,
  labels = '',
): Promise<number> {
  const body = (await service.app.inject({ url: '/metrics' })).body;
  let total = 0;
  for (const line of body.split('\n'))
    if (line.startsWith(`${name}{`) && line.includes(labels))
      total += Number(line.split(' ').pop());
  return total;
}

async function upsertZone(
  service: TestService,
  zone: ReturnType<typeof pipelineAt>,
): Promise<void> {
  const { ack } = await service.app
    .get(EventPublisher)
    .publishEvent(EVENT_TYPES.GEO_ZONE_UPSERTED, zone);
  await service.processed('GEO', 'safety-zones', ack);
}

/**
 * Kit 0.3.1 (K1/K2): the active instance is cut off from NATS — its TCP link
 * held, no FIN or RST, as behind a stalled route or a paused process. It
 * gives its role up after `pinContactTimeoutMs` (half the 3 s pin TTL)
 * before the server pins the standby, so it stops ticking first; the
 * standby takes the positions over; once the link is back the cut-off
 * instance handles none of the positions that reached it meanwhile (they
 * arrive under its old pin) and publishes no duplicate alert.
 */
describe('an active instance cut off from NATS (held link)', () => {
  const LON = 108.7;
  const zone = pipelineAt(LON, 'ha-held-link');
  const durablePrefix = `${uniqueName('hl')}-`;
  const env = { DETECTOR_PINNED_TTL_MS: '3000', ALERT_COOLDOWN_S: '0' };
  const marker = 525_891_001;
  const vessels = [525_891_011, 525_891_012, 525_891_013];
  let proxy: TcpProxy;
  let cut: TestService;
  let standby: TestService;

  beforeAll(async () => {
    proxy = await startTcpProxy(inject('infra').natsUrl);
    cut = await startTestService({
      durablePrefix,
      env: { ...env, NATS_URL: proxy.url },
    });
    await upsertZone(cut, zone);
    await waitFor(() => cut.app.get(ZoneIndex).has(zone.id));
    // The first position pins and activates this instance.
    await cut.processed(
      'AIS_POSITION',
      'safety-positions',
      await publish(cut, position(LON, marker, new Date(), false)),
    );
    expect(cut.app.get(DetectorRegistry).active).toBe(true);
    standby = await startTestService({ durablePrefix, env });
    await waitFor(() => standby.app.get(ZoneIndex).has(zone.id));
  });

  afterAll(async () => {
    proxy.release();
    await cut.app.close();
    await standby.app.close();
    await proxy.close();
    await standby.app
      .get(EventPublisher)
      .publishEvent(EVENT_TYPES.GEO_ZONE_DELETED, {
        id: zone.id,
        orgId: null,
      })
      .catch(() => undefined);
  });

  it(
    'stops before the standby is active and handles none of the positions held meanwhile',
    { timeout: 120_000 },
    async () => {
      expect(standby.app.get(DetectorRegistry).active).toBe(false);
      const handledBefore = await metric(
        cut,
        'aisits_detector_positions_total',
      );

      proxy.hold();
      // Delivered to the pinned, cut-off instance: they wait in the held link.
      const time = new Date(Date.now() - 5_000);
      for (const mmsi of vessels)
        await publish(standby, position(LON, mmsi, time, true));

      // The cut-off instance gives its role up before the standby is pinned.
      let standbyActiveWhenCut: boolean | undefined;
      await waitFor(
        () => {
          if (cut.app.get(DetectorRegistry).active) return undefined;
          standbyActiveWhenCut = standby.app.get(DetectorRegistry).active;
          return true;
        },
        { timeoutMs: 10_000, intervalMs: 20 },
      );
      expect(standbyActiveWhenCut).toBe(false);
      expect(
        await metric(
          cut,
          'aisits_events_consumer_deactivations_total',
          'reason="contact_lost"',
        ),
      ).toBe(1);

      // The standby is pinned and raises each alert once (redelivered after the ack wait).
      for (const mmsi of vessels)
        await waitFor(
          async () =>
            (await alertTypes(standby.app, subjects.alert('ews', mmsi)))
              .length === 1
              ? true
              : undefined,
          { timeoutMs: 60_000, intervalMs: 500 },
        );
      expect(standby.app.get(DetectorRegistry).active).toBe(true);

      // The link is back: what reached the old pin is not handled there.
      proxy.release();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(await metric(cut, 'aisits_detector_positions_total')).toBe(
        handledBefore,
      );
      for (const mmsi of vessels) {
        expect(cut.app.get(VesselStateStore).get(mmsi)).toBeUndefined();
        expect(
          await alertTypes(standby.app, subjects.alert('ews', mmsi)),
        ).toEqual([RAISED]);
      }
      expect(cut.app.get(DetectorRegistry).active).toBe(false);
    },
  );
});

/**
 * Kit 0.3.1 (K6): the active instance resolves an occurrence and is lost
 * within the alert cooldown, before the resolution is announced. The row
 * keeps the resolution's event id; the next active instance announces it at
 * once on activation, with that id, exactly once.
 */
describe('a resolution left unannounced by an instance lost within the cooldown', () => {
  const LON = 108.8;
  const zone = pipelineAt(LON, 'ha-unannounced');
  const durablePrefix = `${uniqueName('ua')}-`;
  const env = { DETECTOR_PINNED_TTL_MS: '3000', ALERT_COOLDOWN_S: '300' };
  const vessel = 525_892_001;
  const probe = 525_892_009;
  let proxy: TcpProxy;
  let lost: TestService;
  let next: TestService | undefined;

  beforeAll(async () => {
    proxy = await startTcpProxy(inject('infra').natsUrl);
    lost = await startTestService({
      durablePrefix,
      env: { ...env, NATS_URL: proxy.url },
    });
    await upsertZone(lost, zone);
    await waitFor(() => lost.app.get(ZoneIndex).has(zone.id));
  });

  afterAll(async () => {
    await lost.app.close();
    await next?.app.close();
    await proxy.close().catch(() => undefined);
  });

  it(
    'is announced at once by the next active instance with the stored event id',
    { timeout: 120_000 },
    async () => {
      const t0 = Date.now() - 60_000;
      await lost.processed(
        'AIS_POSITION',
        'safety-positions',
        await publish(lost, position(LON, vessel, new Date(t0), true)),
      );
      await lost.processed(
        'AIS_POSITION',
        'safety-positions',
        await publish(
          lost,
          position(LON, vessel, new Date(t0 + 10_000), false),
        ),
      );
      const subject = subjects.alert('ews', vessel);
      // Resolved, but the announcement waits for the 300 s cooldown.
      expect(await alertTypes(lost.app, subject)).toEqual([RAISED]);

      // The instance is lost (its link to NATS gone for good): nothing it sends arrives.
      await proxy.close();
      next = await startTestService({ durablePrefix, env });
      const db = next.app.get<unknown, Database<typeof schema>>(DRIZZLE_DB);
      const rowsOf = () =>
        db
          .select()
          .from(schema.events)
          .where(eq(schema.events.mmsi, vessel))
          .orderBy(asc(schema.events.createdAt));
      const [row] = await rowsOf();
      expect(row).toMatchObject({ status: 'resolved' });
      expect(row?.resolutionEventId).toEqual(expect.any(String));
      expect(row?.resolutionAnnouncedAt).toBeNull();

      // A position pins the new instance once the old pin lapsed: activation announces it.
      await publish(next, position(LON, probe, new Date(), false));
      const service = next;
      const envelopes = await waitFor(
        async () => {
          const stored = await alertEnvelopes(service.app, subject);
          return stored.length === 2 ? stored : undefined;
        },
        { timeoutMs: 60_000, intervalMs: 500 },
      );
      const [, resolution] = envelopes;
      expect(resolution?.type).toBe(RESOLVED);
      expect(resolution?.id).toBe(row?.resolutionEventId);
      expect((resolution?.data as AlertResolvedV1).alertId).toBe(row?.id);
      await waitFor(async () =>
        (await rowsOf())[0]?.resolutionAnnouncedAt === null ? undefined : true,
      );
      // Once only, also after a while.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(await alertTypes(service.app, subject)).toEqual([
        RAISED,
        RESOLVED,
      ]);
    },
  );
});
