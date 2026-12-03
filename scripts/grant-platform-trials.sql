-- Premium-platform gate (2026-12-03): run ONCE, right after setting
-- PLATFORM_GATE_ENABLED=true, so existing Free workspaces that already post to
-- a non-Meta platform get the same 7-day trial new signups get.
-- Idempotent: never shortens or re-extends an existing trial.
--   docker exec -i postautomation-postgres-1 psql -U postautomation postautomation < scripts/grant-platform-trials.sql
BEGIN;
UPDATE "Organization" o
SET "trialEndsAt" = now() + interval '7 days'
WHERE o.plan = 'FREE'
  AND o."trialEndsAt" IS NULL
  AND EXISTS (
    SELECT 1 FROM "Channel" c
    WHERE c."organizationId" = o.id
      AND c."isActive" AND c."disconnectedAt" IS NULL
      AND c.platform::text NOT IN ('FACEBOOK','INSTAGRAM','THREADS')
  )
RETURNING o.id, o.name, o."trialEndsAt";
COMMIT;
