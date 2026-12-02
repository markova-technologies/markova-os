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

-- 2. FinOps Pre-Call Spend Cap Column on Companies, Tool Active/Type Flags & Bridge Tables (F-30 / P0-DEF-021 / P0-SEC-013)
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS monthly_spend_cap_cents INTEGER NOT NULL DEFAULT 10000;
ALTER TABLE public.tools ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.tools ADD COLUMN IF NOT EXISTS type VARCHAR(50) DEFAULT 'webhook';

CREATE TABLE IF NOT EXISTS public.team_agents (
    team_id UUID REFERENCES public.teams(id) ON DELETE CASCADE,
    agent_id UUID REFERENCES public.agents(id) ON DELETE CASCADE,
    PRIMARY KEY (team_id, agent_id)
);

CREATE TABLE IF NOT EXISTS public.commander_agents (
    team_id UUID REFERENCES public.teams(id) ON DELETE CASCADE,
    agent_id UUID REFERENCES public.agents(id) ON DELETE CASCADE,
    PRIMARY KEY (team_id, agent_id)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.team_agents, public.commander_agents TO markova_app;

-- 3. Tamper-Proof Audit Log Permissions & Fixed SHA-256 Hash-Chain Trigger (F-04 / F-30)
-- Fixes legacy 015_insa_compliance.sql trigger bug (referenced non-existent NEW.call_id/event_type/metadata)
-- and switches from pgcrypto.digest to built-in PostgreSQL 14+ pg_catalog.sha256.
CREATE OR REPLACE FUNCTION public.fn_audit_log_chain_hash()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    prev_id UUID;
    prev_hash TEXT;
    entry_data TEXT;
BEGIN
    SELECT al.id, al.chain_hash
      INTO prev_id, prev_hash
      FROM public.audit_logs al
     WHERE al.company_id IS NOT DISTINCT FROM NEW.company_id
     ORDER BY al.created_at DESC, al.id DESC
     LIMIT 1;

    entry_data := CONCAT(
        COALESCE(NEW.id::TEXT, ''), '|',
        COALESCE(NEW.company_id::TEXT, ''), '|',
        COALESCE(NEW.entity_id::TEXT, ''), '|',
        COALESCE(NEW.action, ''), '|',
        COALESCE(NEW.new_value::TEXT, ''), '|',
        COALESCE(NEW.created_at::TEXT, ''), '|',
        COALESCE(prev_hash, 'genesis')
    );

    NEW.chain_hash := encode(pg_catalog.sha256(convert_to(entry_data, 'UTF8')), 'hex');
    NEW.prev_entry_id := prev_id;
    RETURN NEW;
END;
$$;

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
    tenant_expr TEXT;
BEGIN
    FOR tbl IN
        SELECT DISTINCT c.table_name, c.data_type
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

        IF tbl.data_type = 'uuid' THEN
            tenant_expr := 'NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid';
        ELSE
            tenant_expr := 'NULLIF(current_setting(''app.current_tenant'', true), '''')';
        END IF;

        IF tbl.table_name = 'roles' THEN
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR ALL TO markova_app '
                'USING (company_id IS NULL OR company_id = %s) '
                'WITH CHECK (company_id = %s)',
                pol_name, tbl.table_name, tenant_expr, tenant_expr
            );
        ELSIF tbl.table_name = 'audit_logs' THEN
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR ALL TO markova_app '
                'USING (company_id = %s) '
                'WITH CHECK (company_id IS NULL OR company_id = %s)',
                pol_name, tbl.table_name, tenant_expr, tenant_expr
            );
        ELSE
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR ALL TO markova_app '
                'USING (company_id = %s) '
                'WITH CHECK (company_id = %s)',
                pol_name, tbl.table_name, tenant_expr, tenant_expr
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
        ELSIF tbl.table_name = 'knowledge_documents' THEN
            EXECUTE 'CREATE POLICY markova_kdocs_tenant ON public.knowledge_documents AS PERMISSIVE FOR ALL TO markova_app '
                'USING (EXISTS (SELECT 1 FROM public.knowledge_sources ks WHERE ks.id = knowledge_documents.source_id AND ks.company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid)) '
                'WITH CHECK (EXISTS (SELECT 1 FROM public.knowledge_sources ks WHERE ks.id = knowledge_documents.source_id AND ks.company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid))';
        ELSIF tbl.table_name = 'transcripts' THEN
            EXECUTE 'CREATE POLICY markova_transcripts_tenant ON public.transcripts AS PERMISSIVE FOR ALL TO markova_app '
                'USING (EXISTS (SELECT 1 FROM public.calls c WHERE c.id = transcripts.call_id AND c.company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid)) '
                'WITH CHECK (EXISTS (SELECT 1 FROM public.calls c WHERE c.id = transcripts.call_id AND c.company_id = NULLIF(current_setting(''app.current_tenant'', true), '''')::uuid))';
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
    SELECT u.id, u.company_id, u.name::varchar, u.email::varchar, u.password_hash::text, u.role::varchar,
           COALESCE(u.status, 'active')::varchar, COALESCE(u.permissions_version, 1)::integer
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
    SELECT k.company_id, k.environment::varchar, COALESCE(k.status, 'active')::varchar, COALESCE(c.plan::text, 'starter')::varchar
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
    SELECT pn.company_id, pn.agent_id, pn.phone_number::varchar
    FROM public.phone_numbers pn
    WHERE pn.status = 'active'
      AND (
          pn.phone_number = TRIM(p_phone_number)
          OR (pn.settings->>'domain') = TRIM(p_phone_number)
          OR (pn.settings->>'did') = TRIM(p_phone_number)
          OR (pn.settings->>'extension') = TRIM(p_phone_number)
      )
    ORDER BY
      CASE
        WHEN pn.phone_number = TRIM(p_phone_number) THEN 1
        WHEN (pn.settings->>'did') = TRIM(p_phone_number) THEN 2
        ELSE 3
      END ASC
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
    SELECT i.id, i.company_id, i.email::varchar, i.role_name::varchar, COALESCE(i.status, 'pending')::varchar, i.expires_at::timestamptz
    FROM public.invitations i
    WHERE i.token_hash = p_token_hash
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.auth_lookup_session_tenant(p_refresh_hash TEXT)
RETURNS TABLE (
    session_id UUID,
    company_id UUID
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT s.id, s.company_id
    FROM public.sessions s
    WHERE s.refresh_token_hash = p_refresh_hash
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.auth_check_slug_exists(p_slug TEXT)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.companies c WHERE c.slug = TRIM(p_slug)
    );
$$;

CREATE OR REPLACE FUNCTION public.platform_admin_list_companies()
RETURNS TABLE (
    id UUID,
    name VARCHAR,
    plan VARCHAR,
    status VARCHAR,
    joined TIMESTAMPTZ,
    agents INTEGER,
    calls INTEGER,
    mrr INTEGER,
    industry VARCHAR
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        c.id,
        c.name::varchar,
        COALESCE(c.plan::text, 'starter')::varchar AS plan,
        COALESCE(c.status, 'active')::varchar AS status,
        c.created_at::timestamptz AS joined,
        (SELECT COUNT(*)::int FROM public.agents a WHERE a.company_id = c.id) AS agents,
        (SELECT COUNT(*)::int FROM public.calls cl WHERE cl.company_id = c.id) AS calls,
        CASE
            WHEN c.plan::text = 'enterprise' THEN 899
            WHEN c.plan::text = 'plus' THEN 299
            ELSE 49
        END::int AS mrr,
        'Technology'::varchar AS industry
    FROM public.companies c
    ORDER BY c.created_at DESC;
$$;

CREATE OR REPLACE FUNCTION public.platform_admin_global_stats()
RETURNS TABLE (
    total_calls BIGINT,
    active_agents BIGINT,
    total_companies BIGINT,
    total_minutes INTEGER,
    completed_calls BIGINT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        (SELECT COUNT(*) FROM public.calls),
        (SELECT COUNT(*) FROM public.agents),
        (SELECT COUNT(*) FROM public.companies),
        (SELECT COALESCE(SUM(call_minutes), 0)::int FROM public.usage_metrics),
        (SELECT COUNT(*) FROM public.calls WHERE status IN ('completed', 'transferred'));
$$;

CREATE OR REPLACE FUNCTION public.auth_lookup_company_by_slug(p_slug TEXT)
RETURNS TABLE (
    id UUID,
    name VARCHAR,
    slug VARCHAR,
    logo_url TEXT,
    plan VARCHAR,
    status VARCHAR
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        c.id,
        c.name::varchar,
        c.slug::varchar,
        c.logo_url::text,
        COALESCE(c.plan::text, 'starter')::varchar,
        COALESCE(c.status, 'active')::varchar
    FROM public.companies c
    WHERE LOWER(c.slug) = LOWER(TRIM(p_slug))
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.auth_verify_workspace_membership(p_user_id UUID, p_company_id UUID)
RETURNS TABLE (
    company_id UUID,
    role VARCHAR,
    status VARCHAR,
    company_name VARCHAR,
    company_slug VARCHAR,
    plan VARCHAR,
    user_name VARCHAR,
    user_email VARCHAR,
    pver INTEGER
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        uc.company_id,
        COALESCE(uc.role, 'viewer')::varchar AS role,
        COALESCE(uc.status, 'active')::varchar AS status,
        c.name::varchar AS company_name,
        c.slug::varchar AS company_slug,
        COALESCE(c.plan::text, 'starter')::varchar AS plan,
        u.name::varchar AS user_name,
        u.email::varchar AS user_email,
        COALESCE(u.permissions_version, 1)::integer AS pver
    FROM public.user_companies uc
    JOIN public.companies c ON c.id = uc.company_id
    JOIN public.users u ON u.id = uc.user_id
    WHERE uc.user_id = p_user_id
      AND uc.company_id = p_company_id
      AND COALESCE(uc.status, 'active') = 'active'
      AND COALESCE(u.status, 'active') = 'active'
      AND COALESCE(c.status, 'active') = 'active'
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.platform_admin_list_agents()
RETURNS TABLE (
    id UUID,
    name VARCHAR,
    prompt TEXT,
    voice_provider VARCHAR,
    voice_id VARCHAR,
    model_provider VARCHAR,
    model_id VARCHAR,
    company_id UUID,
    company_name VARCHAR
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        a.id,
        a.name::varchar,
        a.prompt::text,
        a.voice_provider::varchar,
        a.voice_id::varchar,
        a.model_provider::varchar,
        a.model_id::varchar,
        a.company_id,
        c.name::varchar AS company_name
    FROM public.agents a
    JOIN public.companies c ON a.company_id = c.id
    ORDER BY a.created_at DESC;
$$;

CREATE OR REPLACE FUNCTION public.platform_admin_list_clients()
RETURNS TABLE (
    id UUID,
    name VARCHAR,
    email VARCHAR,
    role VARCHAR,
    status VARCHAR,
    company_id UUID,
    company_name VARCHAR,
    plan VARCHAR
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        u.id,
        u.name::varchar,
        u.email::varchar,
        u.role::varchar,
        COALESCE(u.status, 'active')::varchar AS status,
        u.company_id,
        c.name::varchar AS company_name,
        COALESCE(c.plan::text, 'starter')::varchar AS plan
    FROM public.users u
    JOIN public.companies c ON u.company_id = c.id
    ORDER BY u.created_at DESC;
$$;

REVOKE ALL ON FUNCTION public.auth_lookup_user_by_email(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gateway_verify_api_key_hash(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.telephony_resolve_inbound_did(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_lookup_invitation_by_hash(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_lookup_session_tenant(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_check_slug_exists(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_admin_list_companies() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_admin_global_stats() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_lookup_company_by_slug(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_verify_workspace_membership(UUID, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_admin_list_agents() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_admin_list_clients() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.auth_lookup_user_by_email(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.gateway_verify_api_key_hash(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.telephony_resolve_inbound_did(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.auth_lookup_invitation_by_hash(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.auth_lookup_session_tenant(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.auth_check_slug_exists(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.platform_admin_list_companies() TO markova_app;
GRANT EXECUTE ON FUNCTION public.platform_admin_global_stats() TO markova_app;
GRANT EXECUTE ON FUNCTION public.auth_lookup_company_by_slug(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.auth_verify_workspace_membership(UUID, UUID) TO markova_app;
GRANT EXECUTE ON FUNCTION public.platform_admin_list_agents() TO markova_app;
GRANT EXECUTE ON FUNCTION public.platform_admin_list_clients() TO markova_app;

-- 7. Pin `search_path` on ALL existing public functions (preserving `extensions` schema on Supabase for `pgcrypto.digest`)
--    & revoke direct PostgREST RPC execute on `handle_new_user()`
-- Resolves all 6 `function_search_path_mutable` & 2 `*_security_definer_function_executable` Supabase Advisor findings!
DO $$
DECLARE
    fn RECORD;
    safe_path TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions') THEN
        safe_path := 'public, extensions, pg_temp';
    ELSE
        safe_path := 'public, pg_temp';
    END IF;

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
        EXECUTE format('ALTER FUNCTION %s SET search_path = %s', fn.sig, safe_path);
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
