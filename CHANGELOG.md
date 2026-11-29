# Changelog

All notable changes to `ais-its-safety-service` are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the service adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Tests only, no change of the service: `test/stats.int.test.ts` failed intermittently in CI
  (`ewsStatus` 3 instead of 1 for 525990004). It seeded that vessel's EWS warning with a random,
  unknown pipeline zone id and no fleet entry: a state the detector cannot produce. When the
  instance activated after the seeding (its first position, from the backlog of the files run
  before), the EWS detector re-assessed that state, as it does for states naming an org-owned or
  unknown pipeline since 0.2.1, and stored it as safe. The file now publishes organization X's
  pipeline zone and vessel and seeds the state the detector computes. It also waits for the
  activation and its re-assessments before the tests read, and checks the expected counts for
  every reader and the owner's view of the zone.

## [0.2.1] - 2026-11-29

Upgrade to `@darmawanweb/ais-its-contracts` 0.4.1 and `@darmawanweb/ais-its-nest` 0.3.1 (kit
patch K1–K9) with its optional resolution hooks (K6), and fixes of the central integration.
**Rolling update from 0.2.0**: migration `0004_resolution_announcements` only adds nullable columns
and partial indexes (no rewrite); 0.2.0 and 0.2.1 instances share the durables. Resolutions a
0.2.0 instance records carry no event id and are not announced again after a crash (as before).

### Added

- `LICENSE` (Private License, as the other AIS Maritime Intelligence repositories) and a
  _License_ section in the README.
- **Resolutions a crash would lose** (kit 0.3.1 K6): `events.resolution_event_id` (the id of the
  `alert.resolved.v1` the SDK assigned when the occurrence ended, stored by `onResolved`, cleared
  when the occurrence reopens) and `resolution_announced_at` (`onResolutionPublished`, matched by
  alert id and event id); `loadUnannounced` returns the resolved, unannounced rows of the last day.
  An instance that crashes or loses its role within the alert cooldown no longer loses the
  announcement: the next active instance announces it at once on activation, with the stored event
  id (consumers deduplicate a second copy by that id); a re-raise afterwards opens a new
  occurrence. Migration `0004_resolution_announcements` (columns and the partial index
  `events_unannounced_idx`).
- `GET /api/v2/safety/vessels` answers `X-Truncated: true|false` (`true` when more states matched
  than `limit`; the highest MMSIs are left out), documented in `openapi.json` and exposed to
  cross-origin browsers (`SAFETY_CORS`). The live map no longer has to guess from a full page
  (central integration finding).
- `EncounterDto.active` on every row of `GET /api/v2/safety/encounters`, computed with the rule of
  the `active` filter (the pair's latest sample since the cut-off belongs to the encounter and is
  above `none`) at the cut-off of the first page, which every page's cursor keeps. The collision
  page no longer needs a second `active=true` request to label rows (central integration finding).

### Changed

- Dependencies: `@darmawanweb/ais-its-contracts` `^0.4.1` and `@darmawanweb/ais-its-nest`
  `^0.3.1` (one copy of each). The exclusive `safety-positions` consumer gives its role up after
  `pinContactTimeoutMs(DETECTOR_PINNED_TTL_MS)` (half the TTL) without server contact
  (`contact_lost`) or after a pause of the process (`paused`): the detectors stop ticking at once,
  positions buffered across the pause are handed back (and dropped as stale when they come back
  after newer ones); metric `aisits_events_consumer_deactivations_total{consumer,reason}`. The NATS
  drain at shutdown is bounded.
- NATS credentials (kit `^0.3.2` with contracts `^0.4.2`, kit UPGRADING 0.3.1 -> 0.3.2; one copy
  of each in the lockfile): `NATS_USER` + `NATS_PASSWORD`, `NATS_TOKEN`, `NATS_CREDS_FILE` or
  `NATS_NKEY_SEED`, and `NATS_TLS_CA_FILE` for a private CA (README _Configuration_,
  `.env.example`). The startup line names the method; a production instance without credentials
  logs a warning at connect (`NATS_ALLOW_ANONYMOUS=true` for a bus protected otherwise). No code
  change.
- `Dockerfile`: the `node:24-alpine` base image is pinned by digest (Dependabot's `docker`
  updates move it).
- `GET /safety/encounters` reads the collision clock for every first page (one indexed `max()`),
  not only with `active`.

### Fixed

- EWS: when an organization's pipeline zone was deleted, deactivated or made private, its open
  alerts were resolved but the stored state of a vessel that stopped reporting kept
  `ewsStatus` 0 (danger) and the deleted zone as `nearestPipelineZoneId` until the vessel reported
  again (`GET /safety/vessels`, `/safety/stats` and the authority dashboard counted it). The EWS
  detector now re-assesses the stored states that name the changed pipeline (on the zone change on
  the active instance, and on activation for changes no active instance saw) from the vessel's last
  position over the pipelines that still apply, with the stored part's event time, and reports the
  result through the state writer (`vessel_state`, `safety:states`); partial index
  `vessel_state_pipeline_idx`. A re-assessment raises no alert (the vessel's next position does).
  Regression tests in `ews.detector.spec.ts` and `test/pipeline-change.int.test.ts`.

- Collision: a pair ended by one vessel's newer report (the vessels passed, `alert.resolved.v1`)
  was opened again by the other vessel's older report handled after it — positions of different
  vessels are evaluated concurrently, so a backlog delivers one vessel ahead of the other — and
  raised a second alert and encounter for the same passage. The encounter tracker now keeps the
  event time of each ended pair's last evaluation (for twice `COLLISION_MAX_AGE_S` of event time)
  and ignores older evaluations, as it already did for tracked pairs (found by the central
  end-to-end suite; regression tests in `collision.detector.spec.ts` and
  `encounter-tracker.spec.ts`).

### Verified

- HA (`test/ha-pause.int.test.ts`): an active instance behind a held link to NATS gives its role up
  before the standby is active (no tick, no duplicate alert), and none of the positions that reached
  it meanwhile is handled there once the link is back; after an instance is lost within the
  cooldown, the next active instance announces the resolution once on activation with the stored
  event id.

## [0.2.0] - 2026-11-22

Upgrade to `@darmawanweb/ais-its-contracts` 0.4.0 and `@darmawanweb/ais-its-nest` 0.3.0 (the local
failover and `last_seen_at` workarounds give way to the kit), published alert resolutions, the
web app's backend gaps, and the hardening after the 0.1.0 review. **Deploy after notification
0.4** (it handles `alert.resolved.v1`; older instances skip it).

### Added

- **Published resolutions**: the end of an `ews` or `collision` occurrence is announced as
  `alert.resolved.v1` on the raise's subject `alert.v1.<type>.<mmsi>` (stream `ALERTS`) once
  `ALERT_COOLDOWN_S` since the last raise passed, on deactivation or on a graceful stop; a re-raise
  within the cooldown reopens the occurrence and announces nothing. `safety.events` remains the
  record (REST unchanged).
- **Failover handled by the kit**: an instance becomes active on the first position after it was
  pinned; it reloads the open occurrences from `events` (`loadOpen` with `domain`, `methodId`,
  `firstOccurredAt`, `lastOccurredAt`) before that position. `collision` restarts its pair
  tracker in `onActivated`; `ews` resolves in `onActivated` the open occurrences whose pipeline
  zone was deleted, deactivated or became another organization's while it stood by.
- **Localizable texts** (platform convention): alerts and resolutions carry `messageKey` and
  `messageParams` in their `data` (`safety.ews.anchored_near_pipeline`, `safety.collision.risk`,
  the `…resolved_*` keys, `…escalated` / `…superseded` of replaced events); the English `title` /
  `message` are unchanged. Distances are params in whole metres (`cpaM`, `rangeM`, `minCpaM`, the
  cross-service convention) next to the nautical miles of the English sentence (`cpaNm`, `rangeNm`,
  `minCpaNm`). README table "Localizable texts".
- REST: `vessel` / `relatedVessel` on safety events and `vesselA` / `vesselB` on encounters
  (`{ id, name, typeCode }` from the `vessels` projection, shared across tenants); `typeCode` on the
  vessel identity of safety states; `nearestPipeline` `{ id, code, name }` on safety states (hidden
  like `pipelineDistanceM`); encounters gain `messageKey` / `messageParams`, `history[].cpaPositions`
  (predicted positions at the CPA, method `collision.cpa_tcpa`) and the filters `active` and
  `bbox`. `active=true` keeps the newest encounter of each pair whose latest sample is above `none`
  and at most `COLLISION_MAX_AGE_S` + `COLLISION_SAMPLE_INTERVAL_S` + 30 s older than the collision
  detector's event clock (the AIS time of its newest evaluation, never later than the request
  time); an encounter followed by a newer one of its pair (a takeover or restart) has ended. The
  cursor keeps the cut-off.
- REST: `GET /safety/stats?bbox&since` for dashboards (the web app listed
  `GET /safety/vessels?ewsStatus=0,1&limit=5000` and counted in the browser) →
  `{ ews: { danger, warning, methodId }, collision: { high, medium, methodId }, since, at }`: the
  vessels in EWS danger / warning and those with a `high` / `medium` collision risk among the
  states `GET /safety/vessels` lists for the same window (default 24 h, same validation), without
  its `limit`. One statement over the existing partial index `vessel_state_at_risk_idx` (no
  migration); the same counts for every reader with `safety:read`, since the states are shared
  (spec §8.5). A 0.1.0 replica answers `404` while a rollout is in progress.
- `DETECTOR_PINNED_TTL_MS` (default 30 000, the kit's): pinned TTL of the exclusive position
  consumer, i.e. the failover time when the active instance dies.
- Migration `0002_private_pipelines_open_events`: `vessel_state.nearest_pipeline_org_id`
  (back-filled from the `zones` projection) and the partial index `events_open_time_idx`.
- Migration `0003_collision_clock`: the partial index `vessel_state_collision_evaluated_idx`, from
  which `GET /safety/encounters?active` reads the collision detector's event clock.
- Tests: two-instance failover on the kit's activation (graceful stop, reload before the first
  position, nothing raised twice, stream contents by event type), resolution timing with the real
  runner (`test/resolutions.int.test.ts`), active encounters across a takeover and with AIS time
  behind the wall clock (`test/encounters.int.test.ts`), harness tests for resolution events,
  activation and standby, `onRepeated`, texts, CPA positions and active encounters, the sanitized
  log of a failed projection rebuild; `GET /safety/stats` over seeded states (window, the same
  counts as the filtered list, the five roles with `safety:read`, validation, the plan on the
  partial index: `test/stats.int.test.ts`); a pair at risk across a takeover that never reports
  again (`test/takeover-states.int.test.ts`), the collision resets of the writer and the detector.
  `test/encounters.int.test.ts` starts from an empty `AIS_POSITION` stream: its new durable
  replayed the positions of the files that ran before, which moved the global event clocks ahead
  of its lagging AIS time in some file orders.

### Changed

- Dependencies: contracts `^0.4.0`, kit `^0.3.0`; the direct `prom-client` dependency is gone
  (metric types from `@darmawanweb/ais-its-nest/metrics`); `.pnpmfile.cjs` keeps the `@nestjs/terminus`
  gRPC peers and TypeScript out of the production install (no testcontainers, dockerode, ssh2,
  `@grpc/grpc-js` or protobufjs in the image).
- **Deployment**: two or more replicas per deployment with rolling updates (a graceful stop
  releases the pin, a standby takes over at once); the one-replica / `Recreate` guidance and the
  resync gap of `DETECTOR_PINNED_TTL_MS / 2` are gone. The platform chart
  (`infra/helm/ais-its-platform`) still runs one replica with `Recreate` until it is updated
  centrally (README "Deployment: replicas and failover"). `DETECTOR_PINNED_TTL_MS` accepts
  3 000–300 000 (was 2 000; below 3 s the pin may be lost while idle).
- Ticks (collision housekeeping) run only on the active instance; zone and vessel changes resolve
  `ews` alerts only there.
- `events.last_seen_at` follows the kit's `onRepeated` (at most every 60 s of event time per key)
  and the event time of de-escalations and reopenings (`update.occurredAt`), never moving back.
  The collision housekeeping compares `OpenAlert.lastOccurredAt` (event time) with the feed's
  event time, with a grace window from the first position of the active period.
- Path parameters use the kit's `@MmsiParam()` / `@UuidParam()` (`400 VALIDATION_FAILED` with
  `field: 'mmsi'` / `'id'`, documented as `^[0-9]{9}$` / `uuid` in OpenAPI); migrations are read
  from the package's `migrations/` (`MIGRATIONS_DIR`) wherever the process starts; database errors
  in the service's own logs are sanitized (`sanitizeError`, no bound values: encounter samples,
  state writes, the projection rebuild at startup).
- Org-owned pipeline zones are tenant-private (spec §8.5): the `ews` detector measures a vessel
  to the global pipelines and to those of its own organization only. For other tenants the REST
  states show `nearestPipelineZoneId` / `nearestPipeline` / `pipelineDistanceM` of an org-owned
  zone as `null` (the EWS status stays shared; authority and super_admin see the zone), and the
  shared `SAFETY` stream always publishes them as `null`. A zone or vessel changing organization
  resolves the EWS alerts that no longer apply.
- Alert data no longer carries owner organizations (`data.orgId` of `ews`, `data.orgIds` of
  `collision`): consumers resolve ownership in their own `FLEET` projection.
- `GET /safety/encounters` is ordered by encounter (newest first, `encounter_id` = UUIDv7 of the
  start) and its cursor keeps the time window of the first page.
- `GET /safety/events?status=open` without `from` lists every open occurrence instead of the last
  7 days only.
- `openapi.json`: page maximum, path parameter schemas, declared security schemes (kit 0.3).

### Removed

- The local workarounds for kit 0.2: `AlertStateSync` / `DETECTOR_GATE`
  (`src/detectors/alert-state-sync.ts`), `AlertSightings` / `ALERT_SIGHTINGS`
  (`src/detectors/alert-sightings.ts`), the `RESOLVED_ELSEWHERE` resolution and
  `DetectorEventsRepository.recordSighting`; the duplicate `DetectorEventsRepository` provider
  (`persistence: { useClass }` provides it); `src/db/errors.ts` (kit `isUniqueViolation`) and the
  local `MmsiParam` / `EventIdParam` DTOs.

### Fixed

- Failover with stale alert state: a standby that took over raised again what the previous
  instance had raised since its boot (second `alert.raised.v1`, second open row) and missed what it
  had resolved; the kit now reloads the open occurrences on every activation (see Added).
- A standby resolved `ews` alerts of its boot-time state on zone and vessel changes.
- `events` keeps one open row per `dedup_key`: every write that opens a row (new alert,
  escalation, reopening) runs under a per-key advisory lock and resolves the other open rows of
  the key as `superseded` (only escalations did before).
- `events.last_seen_at` is event time throughout: the de-escalation / reopening updates no longer
  write the emitter's wall clock, repeats of an unchanged severity are recorded, and a resolution
  sets `resolved_at` only.
- Encounter pages skipped an active encounter that got a new sample between two page requests
  (keyset on its moving latest sample time).
- Collision bands outlived a takeover or restart: the new active instance resolved the restored
  alert of a pair that never reported again (`pair no longer evaluated`) but left the stored band of
  both vessels (`high` / `medium`, in `GET /safety/vessels`, on `SAFETY` and counted by
  `GET /safety/stats` for as long as their last position stayed inside `since`). Ending the alert
  of a pair it does not follow (that resolution, or a restored pair evaluated without risk) now
  resets the band of each vessel of the pair it follows no other pair of: `SafetyStateSink`
  `resetCollision` (merged with the vessel's pending report, newest part wins; otherwise one
  guarded `UPDATE` per batch that leaves a newer stored part alone), published on `SAFETY` like any
  change.
- `since` of `GET /safety/vessels` (and `GET /safety/stats`) answered `500 INTERNAL_ERROR` for
  ISO-8601 forms that `Date` cannot read (week and ordinal dates, the basic format, hour-only or
  colon-less times, comma fractions, signed years): they are now refused with
  `400 VALIDATION_FAILED` (`code: 'isIso8601'`) like other malformed values.

## [0.1.0] - 2026-11-21

### Added

- Navigational safety service (spec §13.7) on the Detector SDK (spec §18): durable
  `safety-positions` on `AIS_POSITION` (a `DETECTORS` subset on `safety-positions-<ids>`, exclusive
  active instance), in-memory `GEO` / `FLEET` projections, alerts published to `ALERTS` after the
  `events` table stored them, open alerts restored at startup.
- Detector `ews` — pipeline Early Warning System with exact parity to the legacy `checkShipStatus`
  (distance to the nearest active `pipeline` zone line with Turf.js 7 semantics, the SDK's
  `'sphere'` model; only vessels predicted at anchor are rated: `< EWS_DANGER_M` (500 m) danger,
  `< EWS_WARNING_M` (1 750 m) warning, else safe); `ews` alerts on the transition to warning /
  danger and on escalation (`dedupKey = ews:<mmsi>:<zoneId>`), resolved when safe again, when
  another pipeline becomes the nearest one or when the zone is removed; golden tests generated once
  from the legacy function (`scripts/golden/generate-ews-golden.mjs`).
- Detector `collision` — CPA/TCPA from relative motion (SOG/COG vectors, local plane, candidates
  dead-reckoned to the position's time; SOG 102.3 / COG 360 = not available), neighbours within
  `COLLISION_SEARCH_RADIUS_NM` seen within `COLLISION_MAX_AGE_S`, exclusions (predicted at anchor,
  moored / at anchor / aground, slow, diverging, same MMSI), risk bands high / medium / low with
  hysteresis, `collision` alerts for high (critical) and medium (warning) with
  `dedupKey = collision:<minMmsi>:<maxMmsi>`, encounter samples in the `encounters` hypertable;
  pure CPA/TCPA functions tested against hand-computed head-on, crossing, overtaking, parallel,
  diverging and stationary-target cases.
- Per-vessel safety state `vessel_state` (detector parts merged, newest part wins) published as
  `safety.vessel_state.updated.v1` to `SAFETY` on a material change and as a heartbeat
  (`SAFETY_STATE_HEARTBEAT_S`), batched writes with retry and backoff.
- Durable projections `safety-zones` / `safety-fleet` into `zones` / `vessels` (newest snapshot
  wins, tombstoned deletions), rebuilt from the compacted streams at every start.
- Endpoints `GET /api/v2/safety/vessels`, `/vessels/:mmsi`, `/events`, `/events/:id`,
  `/encounters`, `/detectors` (`safety:read`, tenancy per spec §8.5) and `/methodology`.
- Domain metrics `aisits_safety_*` (state publication, writer, encounter samples, tracked pairs,
  projection rebuilds); method ids `ews.pipeline_distance_status` and `collision.cpa_tcpa`.
- Unit tests with the `DetectorTestHarness`; integration tests end to end against TimescaleDB /
  PostGIS and NATS containers.

[Unreleased]: https://github.com/DarmawanWeb/ais-its-safety-service/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/DarmawanWeb/ais-its-safety-service/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/DarmawanWeb/ais-its-safety-service/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/DarmawanWeb/ais-its-safety-service/releases/tag/v0.1.0
