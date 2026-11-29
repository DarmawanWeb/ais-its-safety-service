import { EVENT_TYPES } from '@darmawanweb/ais-its-contracts/events';
import {
  destinationPoint,
  makeTestZone,
  toPositionPayload,
  type VesselPosition,
  ZoneIndex,
} from '@darmawanweb/ais-its-nest/analytics';
import { EventPublisher } from '@darmawanweb/ais-its-nest/nats';
import { waitFor } from '@darmawanweb/ais-its-nest/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTestService, type TestService } from './support/test-service.js';

// A pipeline along 108.90°E (3.55°S–3.45°S), away from the other test files.
const PIPELINE = makeTestZone({
  kind: 'pipeline',
  code: 'deleted-pipeline',
  name: 'Pipeline to delete',
  geometry: {
    type: 'LineString',
    coordinates: [
      [108.9, -3.55],
      [108.9, -3.45],
    ],
  },
});
const STOPPED = 525_893_001;

/**
 * Integration finding: a vessel that stopped reporting kept `ewsStatus` 0
 * (danger) and the id of its deleted pipeline in `GET /safety/vessels` and
 * `/safety/stats`. The EWS detector re-assesses the states that name a
 * deleted pipeline from their last position.
 */
describe('the state of a vessel whose pipeline zone is deleted', () => {
  let service: TestService;

  const get = async (url: string) =>
    service.app.inject({
      method: 'GET',
      url,
      headers: await service.authorization({ roles: ['authority'] }),
    });

  beforeAll(async () => {
    service = await startTestService();
    const { ack } = await service.app
      .get(EventPublisher)
      .publishEvent(EVENT_TYPES.GEO_ZONE_UPSERTED, PIPELINE);
    await service.processed('GEO', 'safety-zones', ack);
    await waitFor(() => service.app.get(ZoneIndex).has(PIPELINE.id));
  });

  afterAll(async () => {
    await service.app.close();
  });

  it('no longer reports danger for a pipeline that does not exist', async () => {
    const at = destinationPoint({ lat: -3.5, lon: 108.9 }, 90, 300);
    const position: VesselPosition = {
      mmsi: STOPPED,
      time: new Date(Date.now() - 60_000),
      source: 'primary',
      lat: at.lat,
      lon: at.lon,
      sog: 0.1,
      cog: 0,
      hdg: 511,
      navstatus: 1,
      predictedNavstatus: 1,
      coastDistanceM: null,
      previous: null,
    };
    const { ack } = await service.app
      .get(EventPublisher)
      .publishEvent(
        EVENT_TYPES.AIS_POSITION_RECORDED,
        toPositionPayload(position),
      );
    await service.processed('AIS_POSITION', 'safety-positions', ack);
    const danger = await waitFor(async () => {
      const response = await get(`/api/v2/safety/vessels/${STOPPED}`);
      const state = response.json<{ ewsStatus: number }>();
      return response.statusCode === 200 && state.ewsStatus === 0
        ? state
        : undefined;
    });
    expect(danger).toMatchObject({ nearestPipelineZoneId: PIPELINE.id });

    // The zone is deleted; the vessel reports nothing more.
    const deleted = await service.app
      .get(EventPublisher)
      .publishEvent(EVENT_TYPES.GEO_ZONE_DELETED, {
        id: PIPELINE.id,
        orgId: null,
      });
    await service.processed('GEO', 'safety-zones', deleted.ack);
    const safe = await waitFor(async () => {
      const state = (await get(`/api/v2/safety/vessels/${STOPPED}`)).json<{
        ewsStatus: number;
        pipelineDistanceM: number | null;
      }>();
      return state.ewsStatus === 3 ? state : undefined;
    });
    // Re-assessed over the pipelines left (other files' zones may remain, far away).
    expect(safe).toMatchObject({
      mmsi: STOPPED,
      ewsStatus: 3,
      time: position.time.toISOString(),
    });
    expect(safe).not.toMatchObject({ nearestPipelineZoneId: PIPELINE.id });
    const { pipelineDistanceM } = safe;
    if (pipelineDistanceM !== null)
      expect(pipelineDistanceM).toBeGreaterThan(1750);
    const atRisk = (
      await get('/api/v2/safety/vessels?ewsStatus=0,1&limit=10000')
    ).json<{ mmsi: number }[]>();
    expect(atRisk.map((state) => state.mmsi)).not.toContain(STOPPED);
  });
});
