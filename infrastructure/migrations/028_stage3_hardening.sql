-- Migration 028: Stage 3 INSA Submission Hardening
-- Addresses: INSA-GAP-02 (Dialer FORCE RLS RPC), INSA-GAP-07 (Scoped API Key Permissions),
--            and Machine-Enforced 100% FORCE ROW LEVEL SECURITY Verification.

BEGIN;

-- 1. Outbound Campaign Dialer Discovery RPC under markova_app FORCE RLS (A2 / INSA-GAP-02)
CREATE OR REPLACE FUNCTION public.dialer_list_running_campaigns()
RETURNS TABLE (
    id UUID,
    company_id UUID,
    phone_number_id UUID
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT c.id, c.company_id, c.phone_number_id
    FROM public.campaigns c
    WHERE c.status = 'running';
$$;

REVOKE ALL ON FUNCTION public.dialer_list_running_campaigns() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.dialer_list_running_campaigns() TO markova_app;

-- 2. Scoped API Key Permissions (`permissions` array) + Updated Verify RPC (A7 / INSA-GAP-07)
ALTER TABLE public.tenant_api_keys
    ADD COLUMN IF NOT EXISTS permissions TEXT[] NOT NULL DEFAULT ARRAY['agents:read', 'calls:read', 'knowledge:read'];

-- Backfill any existing pre-Stage-3 keys with standard integration scopes (never wildcard '*' or destructive/billing/key scopes)
UPDATE public.tenant_api_keys
SET permissions = ARRAY[
    'agents:read', 'agents:create', 'agents:update',
    'knowledge:read', 'knowledge:create',
    'calls:read', 'calls:barge',
    'analytics:read', 'crm:read', 'crm:write', 'phone:read'
]
WHERE permissions = ARRAY['agents:read', 'calls:read', 'knowledge:read']
  AND created_at < NOW() - INTERVAL '5 seconds';

DROP FUNCTION IF EXISTS public.gateway_verify_api_key_hash(TEXT);
CREATE FUNCTION public.gateway_verify_api_key_hash(p_key_hash TEXT)
RETURNS TABLE (
    company_id UUID,
    environment VARCHAR,
    status VARCHAR,
    plan VARCHAR,
    permissions TEXT[]
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        k.company_id,
        k.environment::varchar,
        COALESCE(k.status, 'active')::varchar,
        COALESCE(c.plan::text, 'starter')::varchar,
        COALESCE(k.permissions, ARRAY['agents:read', 'calls:read', 'knowledge:read'])::text[]
    FROM public.tenant_api_keys k
    JOIN public.companies c ON c.id = k.company_id
    WHERE k.key_hash = p_key_hash AND k.status = 'active'
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.gateway_verify_api_key_hash(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.gateway_verify_api_key_hash(TEXT) TO markova_app;

-- 3. Machine-Enforced Invariant: 100% of public base tables MUST have ENABLE + FORCE ROW LEVEL SECURITY
DO $$
DECLARE
    unforced_tables TEXT;
BEGIN
    SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
      INTO unforced_tables
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity);

    IF unforced_tables IS NOT NULL THEN
        RAISE EXCEPTION 'FORCE RLS invariant violated — tables missing ENABLE/FORCE ROW LEVEL SECURITY: %', unforced_tables;
    END IF;
END $$;

COMMIT;
