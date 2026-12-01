-- Migration 024: Unified Hybrid Identity, Platform-Operator Separation, Multi-Org Memberships,
--                Hashed Rotating Refresh Sessions, and Permission Versioning
-- Addresses: F-01, F-02, F-12, F-14, F-22, F-23, F-30

BEGIN;

-- 1. Separate Platform Operators strictly from tenant `public.users` (F-01 / F-30)
CREATE TABLE IF NOT EXISTS public.platform_admins (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) NOT NULL UNIQUE,
    name VARCHAR(255) NOT NULL DEFAULT 'Platform Operator',
    password_hash TEXT NOT NULL,
    role VARCHAR(50) NOT NULL DEFAULT 'PLATFORM_ADMIN'
        CHECK (role IN ('SUPER_ADMIN', 'PLATFORM_ADMIN', 'SUPPORT_ADMIN', 'BILLING_ADMIN')),
    totp_secret_enc TEXT,
    totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_platform_admins_email_lower ON public.platform_admins (LOWER(email));

-- 2. Multi-Organization Membership Table (F-02 — prevents overwriting existing users.company_id)
CREATE TABLE IF NOT EXISTS public.user_companies (
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    role VARCHAR(32) NOT NULL DEFAULT 'viewer'
        CHECK (LOWER(role) IN ('owner', 'admin', 'manager', 'supervisor', 'agent', 'analyst', 'developer', 'viewer')),
    department_id UUID,
    status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'removed')),
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, company_id)
);

CREATE INDEX IF NOT EXISTS idx_user_companies_company ON public.user_companies (company_id, status);
CREATE INDEX IF NOT EXISTS idx_user_companies_user ON public.user_companies (user_id, status);

-- 3. Permission Versioning for <50ms Instant Revocation & Role-Demotion Invalidation (F-14)
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS permissions_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'active';

-- Normalize any legacy tenant 'superadmin' rows to 'owner' before enforcing CHECK constraint (F-01)
UPDATE public.users SET role = 'owner' WHERE LOWER(COALESCE(role, '')) = 'superadmin';
UPDATE public.users SET role = 'viewer'
 WHERE LOWER(COALESCE(role, '')) NOT IN ('owner', 'admin', 'manager', 'supervisor', 'agent', 'analyst', 'developer', 'viewer');

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_users_allowed_tenant_role'
    ) THEN
        ALTER TABLE public.users
            ADD CONSTRAINT chk_users_allowed_tenant_role
            CHECK (LOWER(role) IN ('owner', 'admin', 'manager', 'supervisor', 'agent', 'analyst', 'developer', 'viewer'));
    END IF;
END $$;

-- Backfill user_companies from existing users.company_id without data loss
INSERT INTO public.user_companies (user_id, company_id, role, status, joined_at)
SELECT
    u.id,
    u.company_id,
    LOWER(COALESCE(u.role, 'viewer')),
    CASE WHEN COALESCE(u.status, 'active') = 'active' THEN 'active' ELSE 'suspended' END,
    COALESCE(u.created_at, NOW())
FROM public.users u
WHERE u.company_id IS NOT NULL
ON CONFLICT (user_id, company_id) DO NOTHING;

-- 4. Hashed Rotating Refresh Sessions with Family Replay Detection (F-12 / F-14)
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS refresh_token_hash VARCHAR(64);
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS family_id UUID DEFAULT gen_random_uuid();
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS replaced_by UUID;
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_sessions_refresh_token_hash ON public.sessions (refresh_token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_family_id ON public.sessions (family_id);

-- Hash any legacy plaintext refresh tokens in place if legacy column exists
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'sessions' AND column_name = 'refresh_token'
    ) THEN
        EXECUTE $sql$
            UPDATE public.sessions
            SET refresh_token_hash = encode(pg_catalog.sha256(convert_to(refresh_token, 'UTF8')), 'hex'),
                family_id = COALESCE(family_id, id),
                refresh_token = NULL
            WHERE refresh_token IS NOT NULL AND refresh_token_hash IS NULL
        $sql$;
    END IF;
END $$;

-- 5. Hashed Invitation Tokens (F-02 — store SHA-256 hash instead of plaintext token)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'invitations') THEN
        ALTER TABLE public.invitations ADD COLUMN IF NOT EXISTS token_hash VARCHAR(64);
        CREATE INDEX IF NOT EXISTS idx_invitations_token_hash ON public.invitations (token_hash);
        UPDATE public.invitations
        SET token_hash = encode(pg_catalog.sha256(convert_to(token, 'UTF8')), 'hex')
        WHERE token IS NOT NULL AND token_hash IS NULL;
    END IF;
END $$;

-- 6. Remove global 'superadmin' role from tenant roles catalog if seeded (F-01)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'roles') THEN
        DELETE FROM public.roles WHERE LOWER(name) = 'superadmin';
    END IF;
END $$;

COMMIT;
