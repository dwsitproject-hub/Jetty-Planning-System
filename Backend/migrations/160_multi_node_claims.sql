-- Multi-node safety: queue rows are claimed by one API/worker node at a time,
-- and ATG gap jobs record which node owns them.

BEGIN;

-- Email queue: a node stamps claimed_at before sending; a stale claim (crashed node) becomes claimable again.
ALTER TABLE public.notification_deliveries ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

-- ATG gap jobs: owner node and a heartbeat so a restarting node only fails its own or abandoned jobs.
ALTER TABLE public.atg_gap_jobs ADD COLUMN IF NOT EXISTS owner_instance TEXT;
ALTER TABLE public.atg_gap_jobs ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ;

COMMIT;
