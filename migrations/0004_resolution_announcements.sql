-- 0004_resolution_announcements — resolutions a crash would lose (kit 0.3.1, K6) and the states
-- of a changed pipeline (CHANGELOG [0.2.1]).
--
-- Forward-only like 0001–0003: never edit once applied, add 0005_<change>.sql instead.

-- A resolution is announced (alert.resolved.v1) once the key's alert cooldown since its last
-- raise is over. resolution_event_id keeps the event id the Detector SDK assigned when the
-- occurrence ended (AlertPersistence.onResolved), resolution_announced_at when JetStream stored the
-- event (onResolutionPublished). A row resolved with an event id but never announced — the
-- instance crashed or lost its role within the cooldown — is announced at once, with the same
-- event id, by the next active instance (loadUnannounced). Reopening the occurrence clears the
-- event id. Nullable columns without defaults: no table rewrite (events is not compressed).
ALTER TABLE events ADD COLUMN IF NOT EXISTS resolution_event_id uuid;
ALTER TABLE events ADD COLUMN IF NOT EXISTS resolution_announced_at timestamptz;

COMMENT ON COLUMN events.resolution_event_id IS
  'Envelope id of the alert.resolved.v1 announcing the resolution (NULL: none or reopened)';
COMMENT ON COLUMN events.resolution_announced_at IS
  'When JetStream stored that alert.resolved.v1 (NULL: not confirmed yet)';

-- loadUnannounced and onResolutionPublished read the few rows still waiting.
CREATE INDEX IF NOT EXISTS events_unannounced_idx ON events (resolved_at)
  WHERE resolution_event_id IS NOT NULL AND resolution_announced_at IS NULL;

-- A pipeline zone deleted, deactivated or made private: the EWS detector re-assesses the states
-- that name it as their nearest pipeline (EwsDetector.onZoneChanged / onActivated).
CREATE INDEX IF NOT EXISTS vessel_state_pipeline_idx ON vessel_state (nearest_pipeline_zone_id)
  WHERE nearest_pipeline_zone_id IS NOT NULL;
