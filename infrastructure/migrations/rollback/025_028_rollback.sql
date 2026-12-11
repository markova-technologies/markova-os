-- Emergency Rollback Switch for Stage 1..3 RLS Enforcement (Migrations 025..028)
-- Use ONLY per docs/insa/rollback_runbook.md under CTO authorization.
-- Migrations 024..028 are additive schema/function changes so tenant data stays intact.

BEGIN;

DO $$
DECLARE
    tbl RECORD;
BEGIN
    FOR tbl IN
        SELECT c.relname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relforcerowsecurity
    LOOP
        EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY;', tbl.relname);
    END LOOP;
END $$;

COMMIT;
