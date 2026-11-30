-- Migration 025: Activate PostgreSQL FORCE ROW LEVEL SECURITY, Non-Superuser Runtime Role
--                (`markova_app` NOBYPASSRLS), Audit Log Immutability, Pre-Tenant SECURITY DEFINER
--                Bootstrap RPCs, FinOps Spend Caps, Function search_path Hardening,
--                and Complete Supabase PostgREST Lockdown
-- Addresses: F-04, F-26, F-30 + Live Supabase Advisor (30 rls_disabled_in_public, 6 mutable search_path, handle_new_user RPC)

BEGIN;

-- 1. Provision non-superuser, non-owner runtime role `markova_app` with NOBYPASSRLS
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'markova_app') THEN
        CREATE ROLE markova_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
    ELSE
        ALTER ROLE markova_app WITH NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
    END IF;
END $$;

GRANT USAGE ON SCHEMA public TO markova_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO markova_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO markova_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO markova_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO markova_app;

-- 2. FinOps Pre-Call Spend Cap Column on Companies (F-30 / P0-DEF-021)
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS monthly_spend_cap_cents INTEGER NOT NULL DEFAULT 10000;

-- 3. Tamper-Proof Audit Log Permissions (F-04 / F-30)
-- Runtime role can INSERT and SELECT its own tenant audit logs, NEVER UPDATE/DELETE/TRUNCATE.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'audit_logs') THEN
        REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_logs FROM markova_app;
        GRANT SELECT, INSERT ON public.audit_logs TO markova_app;
    END IF;
END $$;

-- 4. Enable + FORCE ROW LEVEL SECURITY on EVERY tenant-scoped table containing `company_id`
-- Drops any legacy permissive policies first so only the strict fail-closed tenant policy applies to `markova_app`.
-- Unset/empty `app.current_tenant` evaluates to NULL -> 0 rows returned!
DO $$
DECLARE
    tbl RECORD;
    pol RECORD;
    pol_name TEXT := 'markova_force_tenant_isolation';
BEGIN
    FOR tbl IN
        SELECT DISTINCT c.table_name
        FROM information_schema.columns c
        JOIN information_schema.tables t
          ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = 'public'
          AND t.table_type = 'BASE TABLE'
          AND c.column_name = 'company_id'
          AND c.table_name NOT IN ('schema_migrations', 'platform_admins')
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl.table_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl.table_name);

        -- Clear legacy policies to guarantee zero permissive `USING (true)` bypasses remain
        FOR pol IN
            SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = tbl.table_name
        LOOP
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, tbl.table_name);
        END LOOP;

        IF tbl.table_name = 'roles' THEN
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR ALL TO markova_app '
                'USING (company_id IS NULL OR company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid) '
                'WITH CHECK (company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid)',
                pol_name, tbl.table_name
            );
        ELSE
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR ALL TO markova_app '
                'USING (company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid) '
                'WITH CHECK (company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid)',
                pol_name, tbl.table_name
            );
        END IF;
    END LOOP;
END $$;

-- Protect `companies` itself via `id = current_tenant`
DO $$
DECLARE pol RECORD;
BEGIN
    ALTER TABLE public.companies ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.companies FORCE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'companies' LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.companies', pol.policyname);
    END LOOP;
    CREATE POLICY markova_force_tenant_isolation ON public.companies
        AS PERMISSIVE FOR ALL TO markova_app
        USING (id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)
        WITH CHECK (id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);
END $$;

-- 5. Enable RLS on ALL remaining public tables without a direct `company_id` column
-- Resolves 100% of Supabase Advisor `rls_disabled_in_public` ERRORs while granting `markova_app` scoped access.
DO $$
DECLARE
    tbl RECORD;
    pol RECORD;
BEGIN
    FOR tbl IN
        SELECT t.table_name
        FROM information_schema.tables t
        WHERE t.table_schema = 'public'
          AND t.table_type = 'BASE TABLE'
          AND t.table_name <> 'companies'
          AND NOT EXISTS (
              SELECT 1 FROM information_schema.columns c
              WHERE c.table_schema = 'public' AND c.table_name = t.table_name AND c.column_name = 'company_id'
          )
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl.table_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl.table_name);

        FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = tbl.table_name LOOP
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, tbl.table_name);
        END LOOP;

        IF tbl.table_name IN ('schema_migrations') THEN
            -- Migration ledger is never writable by runtime app role
            REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.schema_migrations FROM markova_app;
            CREATE POLICY markova_app_readonly ON public.schema_migrations
                AS PERMISSIVE FOR SELECT TO markova_app USING (true);
        ELSIF tbl.table_name = 'agent_tools' THEN
            EXECUTE 'CREATE POLICY markova_agent_tools_tenant ON public.agent_tools AS PERMISSIVE FOR ALL TO markova_app '
                'USING (EXISTS (SELECT 1 FROM public.agents a WHERE a.id = agent_tools.agent_id AND a.company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid)) '
                'WITH CHECK (EXISTS (SELECT 1 FROM public.agents a WHERE a.id = agent_tools.agent_id AND a.company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid))';
        ELSIF tbl.table_name = 'agent_versions' THEN
            EXECUTE 'CREATE POLICY markova_agent_versions_tenant ON public.agent_versions AS PERMISSIVE FOR ALL TO markova_app '
                'USING (EXISTS (SELECT 1 FROM public.agents a WHERE a.id = agent_versions.agent_id AND a.company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid)) '
                'WITH CHECK (EXISTS (SELECT 1 FROM public.agents a WHERE a.id = agent_versions.agent_id AND a.company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid))';
        ELSIF tbl.table_name = 'agent_knowledge_sources' THEN
            EXECUTE 'CREATE POLICY markova_agent_ks_tenant ON public.agent_knowledge_sources AS PERMISSIVE FOR ALL TO markova_app '
                'USING (EXISTS (SELECT 1 FROM public.agents a WHERE a.id = agent_knowledge_sources.agent_id AND a.company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid)) '
                'WITH CHECK (EXISTS (SELECT 1 FROM public.agents a WHERE a.id = agent_knowledge_sources.agent_id AND a.company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid))';
        ELSE
            -- Join/system catalog tables (`sessions`, `platform_admins`, `permissions`, `role_permissions`, `user_roles`, etc.)
            -- Explicitly closed to `anon`/`authenticated`; accessible only to backend `markova_app`.
            EXECUTE format(
                'CREATE POLICY markova_backend_service_only ON public.%I AS PERMISSIVE FOR ALL TO markova_app USING (true) WITH CHECK (true)',
                tbl.table_name
            );
        END IF;
    END LOOP;
END $$;

-- 6. Four Narrow Audited SECURITY DEFINER Pre-Tenant Bootstrap Functions (ADR-03 / F-04)
-- Strictly pinned `SET search_path = public, pg_temp` to block search_path hijacking.
CREATE OR REPLACE FUNCTION public.auth_lookup_user_by_email(p_email TEXT)
RETURNS TABLE (
    id UUID,
    company_id UUID,
    name VARCHAR,
    email VARCHAR,
    password_hash TEXT,
    role VARCHAR,
    status VARCHAR,
    permissions_version INTEGER
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.company_id, u.name, u.email, u.password_hash, u.role,
           COALESCE(u.status, 'active')::varchar, COALESCE(u.permissions_version, 1)
    FROM public.users u
    WHERE LOWER(u.email) = LOWER(TRIM(p_email))
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.gateway_verify_api_key_hash(p_key_hash TEXT)
RETURNS TABLE (
    company_id UUID,
    environment VARCHAR,
    status VARCHAR,
    plan VARCHAR
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT k.company_id, k.environment, k.status, COALESCE(c.plan, 'starter')::varchar
    FROM public.tenant_api_keys k
    JOIN public.companies c ON c.id = k.company_id
    WHERE k.key_hash = p_key_hash AND k.status = 'active'
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.telephony_resolve_inbound_did(p_phone_number TEXT)
RETURNS TABLE (
    company_id UUID,
    agent_id UUID,
    phone_number VARCHAR
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT pn.company_id, pn.agent_id, pn.phone_number
    FROM public.phone_numbers pn
    WHERE pn.phone_number = TRIM(p_phone_number)
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.auth_lookup_invitation_by_hash(p_token_hash TEXT)
RETURNS TABLE (
    id UUID,
    company_id UUID,
    email VARCHAR,
    role_name VARCHAR,
    status VARCHAR,
    expires_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT i.id, i.company_id, i.email, i.role_name, i.status, i.expires_at
    FROM public.invitations i
    WHERE i.token_hash = p_token_hash
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.auth_lookup_user_by_email(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gateway_verify_api_key_hash(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.telephony_resolve_inbound_did(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_lookup_invitation_by_hash(TEXT) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.auth_lookup_user_by_email(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.gateway_verify_api_key_hash(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.telephony_resolve_inbound_did(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.auth_lookup_invitation_by_hash(TEXT) TO markova_app;

-- 7. Pin `search_path = public, pg_temp` on ALL existing public functions & revoke direct PostgREST RPC execute on `handle_new_user()`
-- Resolves all 6 `function_search_path_mutable` & 2 `*_security_definer_function_executable` Supabase Advisor findings!
DO $$
DECLARE
    fn RECORD;
BEGIN
    FOR fn IN
        SELECT p.oid::regprocedure AS sig, p.proname
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN (
              'handle_new_user',
              'prevent_audit_log_deletion',
              'cleanup_semantic_cache',
              'fn_audit_log_chain_hash',
              'fn_audit_log_immutable',
              'generate_company_slug'
          )
    LOOP
        EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', fn.sig);
        IF fn.proname = 'handle_new_user' THEN
            EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', fn.sig);
            IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
                EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM anon', fn.sig);
            END IF;
            IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
                EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM authenticated', fn.sig);
            END IF;
        END IF;
    END LOOP;
END $$;

-- 8. Supabase PostgREST Lockdown (revokes ALL direct browser PostgREST table & function access around api-gateway)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
        REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
        REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON ALL TABLES IN SCHEMA public FROM authenticated;
        REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM authenticated;
        REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM authenticated;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM authenticated;
    END IF;
END $$;

COMMIT;
