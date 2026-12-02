# MARKOVA OS V1 — STAGE 2.1 DELTA REMEDIATION & VERIFICATION PLAN (FOR GEMINI 4 NEON)

**Author / Architect ("The Mind"):** Principal Application Security Architect & Forensic Code Auditor  
**Executor ("The Hand"):** Gemini 4 Neon  
**Target Branch:** `feat/markova-os-v1-hardening` *(NEVER touch `main`; NEVER touch `ai call center/`)*  
**Prerequisite Commit:** `a8e02b8` (`Stage 2` complete — `RT-01`..`RT-10` closed; this delta closes `SH-01`..`SH-03` and `BUG-01`..`BUG-03` found in the Turn 97 forensic audit)

---

## 0. MANDATORY OPERATING & DISK-SAFETY RULES FOR NEON

1. **Workspace Rules (`.agents/AGENTS.md` — ZERO EXCEPTIONS):**
   - **Step 0.1 (Turn Start):** Read the tail (`StartLine: 8330`) of `d:\Projects\Markova Projects\Markova Ai Call Center\.agents\skills\Memory\memory.md`, top 35 lines of `d:\Projects\Markova Projects\Markova Ai Call Center\.agents\errors_and_learnings.md`, and this **ENTIRE** `docs/insa/STAGE_2_1_NEON_DELTA_PLAN.md` from line 1 to EOF.
   - **Step 0.2 (Error Logging):** Prepend a `[2026-12-02] Stage 2.1 Forensic Audit Delta Remediations (SH-01..SH-03 & BUG-01..BUG-03)` entry to `.agents/errors_and_learnings.md`.
   - **Step 0.3 (Turn End — NON-NEGOTIABLE):** Append the exact `<USER_REQUEST>` and your full response to `.agents/skills/Memory/memory.md` as the next sequential turn (`### Turn 99`), then stage explicitly, commit, and push to `origin/feat/markova-os-v1-hardening`.
2. **Zero Dependency Changes & Fast Disk-Safe Docker Protocol:**
   - **DO NOT** touch `package.json`, `package-lock.json`, or `requirements.txt` (all 9 packages already have `0` High/Critical CVEs at `a8e02b8` and Docker `npm ci` / `pip install` layers are already cached!).
   - Build images **sequentially** (`one by one`), prune dangling images after each build, run all live suites (`SEC-TC-01..31` + `ADV-01..14`), and **tear down** `markova-sec` containers + `docker rmi` the `markova-sec-*:latest` images at the end so `C:` (`~3.76 GB`) and `D:` (`~17.6 GB`) stay completely clean!

---

## 1. SUMMARY OF ALL 6 FORENSIC AUDIT FINDINGS TO CLOSE (`SH-01..03` & `BUG-01..03`)

| ID | Severity | File & Lines | Vulnerability / Production Bug | Surgical Fix |
| :--- | :---: | :--- | :--- | :--- |
| **`SH-01`** | **CRITICAL** | `services/api-gateway/src/auth.middleware.ts` (`L102–120`, `L229–256`, `L534–555`) | Case-insensitive NestJS/Express routing vs. case-sensitive `req.path` checks allowed uppercase/mixed-case or multi-slash paths (`/API/tools`, `/V1/agents/:id`, `//api/tools`, `/V1/admin/companies`, `/api/agents/:id/test-call`) to skip `ROUTE_PERMISSION_MAP`, Cloudflare ZTNA, or the `live` sandbox guard. | Canonicalize `const path = (req.path \|\| '/').replace(/\/{2,}/g, '/'); const lowerPath = path.toLowerCase();` at top of `AuthMiddleware.use`, evaluate ALL security/ZTNA/public/sandbox/RBAC checks against `lowerPath` & `normalizedRbacPath`. |
| **`SH-02`** | **HIGH** | `services/api-gateway/src/app.controller.ts` (`L137–141`), `auth.middleware.ts` (`L69–71`, `L107`), `proxy.util.ts` (`L73`) | `/v1/keys/verify` remained externally reachable via `AppController`, while API key revocation (`PATCH /v1/keys/:id/revoke`) lacked a `PATCH` entry in `ROUTE_PERMISSION_MAP` (failing with `403` even for `owner`). | Remove `@All('v1/keys/verify')` from `app.controller.ts`, block `/^\/(v1\|api)(\/tenant)?\/keys\/verify(\/.*)?$/i` in `normalizePathForRbac`, add `PATCH` -> `keys:delete` in `ROUTE_PERMISSION_MAP`, and forward `x-service-auth` in `proxy.util.ts`. |
| **`SH-03`** | **HIGH** | `services/orchestrator/main.py` (`L2001–2035`, `L4020`, `L4687–4726`) | `/ws/flow-monitor/{company_id}` still used legacy `HS256` `SUPABASE_JWT_SECRET` (`verify_aud=False`, no Valkey revocation, broken in `AUTH_MODE=local`); `preview_voice` lacked `(agent_id, company_id)` DB ownership (`404`) and `DATA_RESIDENCY_MODE` check; `DOMESTIC_ALLOWED_PROVIDERS` included cloud `edge`/`edge_tts`. | Add RS256 JWKS + Valkey revocation verifier `_verify_ws_tenant_jwt()` on `/ws/flow-monitor/{company_id}`, remove `edge`/`edge_tts` from `DOMESTIC_ALLOWED_PROVIDERS`, and enforce `(agent_id, company_id)` ownership (`404`) + `DATA_RESIDENCY_MODE` (`403`) in `preview_voice`. |
| **`BUG-01`** | **CRITICAL** | `services/auth-service/server.js` (`L816–886`) | `POST /v1/auth/exchange-supabase` queried `users` & inserted `companies`/`users`/`sessions` without `auth_lookup_user_by_email` or `runWithTenantContext`, failing 100% of Google OAuth / Supabase logins under `markova_app` `FORCE RLS`. | Use `public.auth_lookup_user_by_email($1)` and wrap both first-time OAuth company/user provisioning (`newCompanyId`) and existing-user company/session queries inside `runWithTenantContext(...)`. |
| **`BUG-02`** | **HIGH** | `services/auth-service/server.js` (`L1350–1408`, `L3007–3200`) & `025_activate_force_rls.sql` | `GET /v1/workspace/:slug`, `POST /v1/auth/workspace-login`, and `POST /v1/auth/switch-workspace` failed under `FORCE RLS` (`0` rows / cross-tenant `UPDATE users SET company_id` violation), and `workspace-login` referenced non-existent `sessions.refresh_token` column + raw `jwt.sign` without `kid`/`aud`. | Add `SECURITY DEFINER` `auth_lookup_company_by_slug` & `auth_verify_workspace_membership` RPCs in `025_activate_force_rls.sql`, fix `switch-workspace` (Valkey `MGET` + no `users.company_id` mutation + `runWithTenantContext`), and fix `workspace-login` (`refresh_token_hash` + `signTenantJwt` + `runWithTenantContext`). |
| **`BUG-03`** | **MEDIUM** | `services/tenant-service/server.js` (`L455–500`) & `025_activate_force_rls.sql` | `GET /api/admin/agents` and `GET /api/admin/clients` ran raw cross-tenant `SELECT`s returning `[]` under `markova_app` `FORCE RLS`. | Add `SECURITY DEFINER` `platform_admin_list_agents()` & `platform_admin_list_clients()` RPCs in `025_activate_force_rls.sql` and call them in `tenant-service/server.js`. |

---

## 2. PHASE A — EXACT SURGICAL CODE & SQL EDITS (APPLY ALL BEFORE DOCKER BUILD)

### Step 2.1 — Fix `SH-01` & `SH-02` in `services/api-gateway/src/auth.middleware.ts`, `app.controller.ts`, and `proxy.util.ts`

1. **In `services/api-gateway/src/auth.middleware.ts` (`L68–72`):**
   **Target:**
   ```ts
     // API Keys
     { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'POST', permission: 'keys:create' },
     { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'DELETE', permission: 'keys:delete' },
     { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'GET', permission: 'keys:read' },
   ```
   **Replacement:**
   ```ts
     // API Keys
     { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'POST', permission: 'keys:create' },
     { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'PATCH', permission: 'keys:delete' },
     { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'DELETE', permission: 'keys:delete' },
     { pattern: /^\/v1\/(tenant\/)?keys(\/.*)?$/, method: 'GET', permission: 'keys:read' },
   ```

2. **In `services/api-gateway/src/auth.middleware.ts` (`L102–120`), replace `normalizePathForRbac`:**
   **Target:**
   ```ts
   function normalizePathForRbac(rawPath: string): string | null {
     if (rawPath.startsWith('/v1/')) return rawPath;
     if (!rawPath.startsWith('/api/')) return rawPath;

     // Internal-only endpoint: NEVER callable externally via api-gateway
     if (/^\/api\/tenant\/keys\/verify(\/.*)?$/i.test(rawPath)) {
       return null;
     }

     return rawPath
       .replace(/^\/api\/builder(\/|$)/, '/v1$1')
       .replace(/^\/api\/tenant(\/|$)/, '/v1$1')
       .replace(/^\/api\/auth\/users(\/|$)/, '/v1/users$1')
       .replace(/^\/api\/auth\/invitations(\/|$)/, '/v1/invitations$1')
       .replace(/^\/api\/auth\/roles(\/|$)/, '/v1/roles$1')
       .replace(/^\/api\/auth\/departments(\/|$)/, '/v1/departments$1')
       .replace(/^\/api\/auth\/sessions(\/|$)/, '/v1/sessions$1')
       .replace(/^\/api(\/|$)/, '/v1$1');
   }
   ```
   **Replacement:**
   ```ts
   function normalizePathForRbac(cleanLowerPath: string): string | null {
     // Internal-only endpoint: NEVER callable externally under any prefix (/v1 or /api) (RT-01 / SH-02)
     if (/^\/(v1|api)(\/tenant)?\/keys\/verify(\/.*)?$/i.test(cleanLowerPath)) {
       return null;
     }

     if (cleanLowerPath.startsWith('/v1/')) return cleanLowerPath;
     if (!cleanLowerPath.startsWith('/api/')) return cleanLowerPath;

     return cleanLowerPath
       .replace(/^\/api\/builder(\/|$)/, '/v1$1')
       .replace(/^\/api\/tenant(\/|$)/, '/v1$1')
       .replace(/^\/api\/auth\/users(\/|$)/, '/v1/users$1')
       .replace(/^\/api\/auth\/invitations(\/|$)/, '/v1/invitations$1')
       .replace(/^\/api\/auth\/roles(\/|$)/, '/v1/roles$1')
       .replace(/^\/api\/auth\/departments(\/|$)/, '/v1/departments$1')
       .replace(/^\/api\/auth\/sessions(\/|$)/, '/v1/sessions$1')
       .replace(/^\/api(\/|$)/, '/v1$1');
   }
   ```

3. **In `services/api-gateway/src/auth.middleware.ts` (`L228–256` and `L315–322`), canonicalize `path` + `lowerPath`:**
   **Target (`L228–256`):**
   ```ts
     async use(req: Request, res: Response, next: NextFunction) {
       const path = req.path;

       const requestId = (req.headers['x-request-id'] as string) || uuidv4();
       req.headers['x-request-id'] = requestId;
       res.setHeader('x-request-id', requestId);

       // Security: Always strip client-supplied internal & privilege headers on EVERY request
       delete req.headers['x-gateway-sig'];
       delete req.headers['x-gateway-timestamp'];
       delete req.headers['x-role'];
       delete req.headers['x-admin-role'];
       delete req.headers['x-permissions'];
       delete req.headers['x-subscription-plan'];
       delete req.headers['x-service-auth'];
       delete req.headers['x-tenant-id'];
       delete req.headers['x-company-id'];
       delete req.headers['x-user-id'];
       delete req.headers['x-session-id'];
       delete req.headers['x-impersonator-id'];

       // Platform Admin Perimeter Check (F-01 + F-07): applies to BOTH /v1/admin/* AND /v1/auth/admin/*
       const isAdminLoginPath = /^\/(v1|api)\/auth\/admin\/login$/.test(path);
       const isAdminProtectedPath =
         path.startsWith('/v1/admin') ||
         path.startsWith('/api/admin') ||
         path.startsWith('/v1/auth/admin') ||
         path.startsWith('/api/auth/admin');
   ```
   **Replacement:**
   ```ts
     async use(req: Request, res: Response, next: NextFunction) {
       // Canonicalize multi-slashes and case so case-insensitive NestJS/Express routes cannot bypass gates (SH-01)
       const path = (req.path || '/').replace(/\/{2,}/g, '/');
       const lowerPath = path.toLowerCase();

       const requestId = (req.headers['x-request-id'] as string) || uuidv4();
       req.headers['x-request-id'] = requestId;
       res.setHeader('x-request-id', requestId);

       // Security: Always strip client-supplied internal & privilege headers on EVERY request
       delete req.headers['x-gateway-sig'];
       delete req.headers['x-gateway-timestamp'];
       delete req.headers['x-role'];
       delete req.headers['x-admin-role'];
       delete req.headers['x-permissions'];
       delete req.headers['x-subscription-plan'];
       delete req.headers['x-service-auth'];
       delete req.headers['x-tenant-id'];
       delete req.headers['x-company-id'];
       delete req.headers['x-user-id'];
       delete req.headers['x-session-id'];
       delete req.headers['x-impersonator-id'];

       // Platform Admin Perimeter Check (F-01 + F-07 + SH-01): case-insensitive on BOTH /v1/admin/* AND /api/admin/*
       const isAdminLoginPath = /^\/(v1|api)\/auth\/admin\/login\/?$/.test(lowerPath);
       const isAdminProtectedPath =
         lowerPath.startsWith('/v1/admin') ||
         lowerPath.startsWith('/api/admin') ||
         lowerPath.startsWith('/v1/auth/admin') ||
         lowerPath.startsWith('/api/auth/admin');
   ```

4. **In `services/api-gateway/src/auth.middleware.ts` (`L315–322` and `L533–556`), use `lowerPath` & normalized sandbox guard:**
   **Target (`L315–322`):**
   ```ts
       const isAcceptInvitePath = /^\/(v1|api\/auth)\/users\/accept-invite$/.test(path);
       if (publicPaths.some((regex) => regex.test(path))) {
         return next();
       }
   ```
   **Replacement:**
   ```ts
       const isAcceptInvitePath = /^\/(v1|api\/auth)\/users\/accept-invite\/?$/.test(lowerPath);
       if (publicPaths.some((regex) => regex.test(lowerPath))) {
         return next();
       }
   ```
   **Target (`L533–556`):**
   ```ts
       // Sandbox guard: test-call is sandbox-only
       const env = tenantContext.environment || 'test';
       if (/^\/v1\/agents\/[^/]+\/test-call$/.test(path) && env === 'live') {
         return res.status(HttpStatus.FORBIDDEN).json({
           error: 'test-call is sandbox-only. Use a mk_test_ API key.',
           requestId,
         });
       }

       // 6. Default-Deny Route Allowlist & RBAC Enforcement on BOTH /v1/* and legacy /api/* (P0-SEC-009 / RT-01 / SEC-TC-27)
       // Quarantined, internal-only, or unmapped routes are denied with 403 for ALL tenant callers (including owner & API keys).
       const userRole = (tenantContext.role || '').toLowerCase();
       const isOwner = userRole === 'owner' || tenantContext.permissions?.includes('*');

       if (!isAdminProtectedPath && (path.startsWith('/v1/') || path.startsWith('/api/'))) {
         const normalizedRbacPath = normalizePathForRbac(path);
         if (!normalizedRbacPath) {
           return res.status(HttpStatus.FORBIDDEN).json({
             error: 'Access Denied: Internal endpoint is not externally accessible',
             requestId,
           });
         }
   ```
   **Replacement:**
   ```ts
       // 6. Default-Deny Route Allowlist & RBAC Enforcement on BOTH /v1/* and legacy /api/* (P0-SEC-009 / RT-01 / SH-01 / SH-02)
       // Quarantined, internal-only, or unmapped routes are denied with 403 for ALL tenant callers (including owner & API keys).
       const userRole = (tenantContext.role || '').toLowerCase();
       const isOwner = userRole === 'owner' || tenantContext.permissions?.includes('*');
       const normalizedRbacPath = normalizePathForRbac(lowerPath);

       if (!isAdminProtectedPath && !normalizedRbacPath) {
         return res.status(HttpStatus.FORBIDDEN).json({
           error: 'Access Denied: Internal endpoint is not externally accessible',
           requestId,
         });
       }

       // Sandbox guard: test-call is sandbox-only across BOTH /v1/* and /api/* (SH-01)
       const env = tenantContext.environment || 'test';
       if (normalizedRbacPath && /^\/v1\/agents\/[^/]+\/test-call\/?$/.test(normalizedRbacPath) && env === 'live') {
         return res.status(HttpStatus.FORBIDDEN).json({
           error: 'test-call is sandbox-only. Use a mk_test_ API key.',
           requestId,
         });
       }

       if (!isAdminProtectedPath && normalizedRbacPath && (lowerPath.startsWith('/v1/') || lowerPath.startsWith('/api/'))) {
   ```

5. **In `services/api-gateway/src/app.controller.ts` (`L137–142`), remove external `v1/keys/verify` proxy (`SH-02`):**
   **Target:**
   ```ts
     // Proxy raw JSON body directly to tenant-service (fixes F-28 bodyParser:false and removes F-06 demo key bypass)
     @All('v1/keys/verify')
     verifyKeyV1(@Req() req: Request, @Res() res: Response) {
       return proxyTo(this.tenantServiceUrl, req, res, () => '/api/tenant/keys/verify');
     }
   ```
   **Replacement:** *(delete those 5 lines completely)*

6. **In `services/api-gateway/src/proxy.util.ts` (`L68–75`), forward `x-service-auth` when gateway-signed:**
   **Target:**
   ```ts
         if (gwSig && gwTs && tenantId) {
           headers['x-gateway-sig'] = gwSig;
           headers['x-gateway-timestamp'] = gwTs;
           headers['x-tenant-id'] = tenantId;
           headers['x-company-id'] = tenantId;
   ```
   **Replacement:**
   ```ts
         if (gwSig && gwTs && tenantId) {
           headers['x-gateway-sig'] = gwSig;
           headers['x-gateway-timestamp'] = gwTs;
           headers['x-tenant-id'] = tenantId;
           headers['x-company-id'] = tenantId;
           if (srcReq.headers['x-service-auth']) {
             headers['x-service-auth'] = srcReq.headers['x-service-auth'] as string;
           }
   ```

---

### Step 2.2 — Fix `BUG-01`, `BUG-02`, & `BUG-03` SQL RPCs in `infrastructure/migrations/025_activate_force_rls.sql`

In `infrastructure/migrations/025_activate_force_rls.sql` right after `public.platform_admin_global_stats()` (around line `393`), add the 4 narrow `SECURITY DEFINER` functions with pinned `SET search_path = public, pg_temp` and explicit `REVOKE ALL FROM PUBLIC` + `GRANT EXECUTE TO markova_app`:

```sql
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
```
And append their `REVOKE ALL ... FROM PUBLIC;` + `GRANT EXECUTE ... TO markova_app;` lines right alongside the existing ones (`L394–411`):
```sql
REVOKE ALL ON FUNCTION public.auth_lookup_company_by_slug(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_verify_workspace_membership(UUID, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_admin_list_agents() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_admin_list_clients() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.auth_lookup_company_by_slug(TEXT) TO markova_app;
GRANT EXECUTE ON FUNCTION public.auth_verify_workspace_membership(UUID, UUID) TO markova_app;
GRANT EXECUTE ON FUNCTION public.platform_admin_list_agents() TO markova_app;
GRANT EXECUTE ON FUNCTION public.platform_admin_list_clients() TO markova_app;
```

---

### Step 2.3 — Fix `BUG-03` in `services/tenant-service/server.js` (`L455–500`)

Replace `/api/admin/agents` and `/api/admin/clients` in `services/tenant-service/server.js`:
```js
app.get('/api/admin/agents', adminGuard, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM public.platform_admin_list_agents()');
    res.json(result.rows);
  } catch (error) {
    console.error('Admin Get Agents Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/api/admin/clients', adminGuard, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM public.platform_admin_list_clients()');
    res.json(result.rows);
  } catch (error) {
    console.error('Admin Get Clients Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});
```

---

### Step 2.4 — Fix `BUG-01` & `BUG-02` in `services/auth-service/server.js`

1. **Fix `POST /v1/auth/exchange-supabase` (`L815–915` — `BUG-01`):**
   Extract the core provisioning/session-minting helper `async function provisionOrResolveSupabaseUser(supaClaims, req)` (so both the HTTP route AND our `FORCE RLS` unit/integration check can verify it directly!) using `public.auth_lookup_user_by_email($1)` and `runWithTenantContext`:
   ```js
   async function provisionOrResolveSupabaseUser(supaClaims, req) {
     const email = String(supaClaims.email || '').trim().toLowerCase();
     const subId = supaClaims.sub;
     if (!email) {
       const err = new Error('Verified email claim missing from Supabase token');
       err.statusCode = 401;
       throw err;
     }

     const lookupRes = await pool.query('SELECT * FROM public.auth_lookup_user_by_email($1)', [email]);
     let user = lookupRes.rows[0];

     if (!user) {
       const newCompanyId = uuidv4();
       const displayName = supaClaims.user_metadata?.full_name || supaClaims.user_metadata?.name || email.split('@')[0];
       const compName = supaClaims.user_metadata?.companyName || `${displayName}'s Workspace`;
       let baseSlug = `${compName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'workspace'}-${crypto.randomBytes(3).toString('hex')}`;

       user = await runWithTenantContext(newCompanyId, async () => {
         const client = await pool.connect();
         try {
           await client.query('BEGIN');
           await client.query("SELECT set_config('app.current_tenant', $1, true)", [newCompanyId]);
           await client.query(
             "INSERT INTO companies (id, name, slug, plan, status) VALUES ($1, $2, $3, 'starter', 'active')",
             [newCompanyId, compName, baseSlug]
           );
           const randomHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
           const uIns = await client.query(
             `INSERT INTO users (id, company_id, name, email, password_hash, role, status)
              VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, 'owner', 'active')
              RETURNING id, company_id, name, email, role, status, COALESCE(permissions_version, 1) AS permissions_version`,
             [subId || null, newCompanyId, displayName, email, randomHash]
           );
           const createdUser = uIns.rows[0];
           await client.query(
             "INSERT INTO user_companies (user_id, company_id, role, status) VALUES ($1, $2, 'owner', 'active') ON CONFLICT DO NOTHING",
             [createdUser.id, newCompanyId]
           );
           await client.query('INSERT INTO usage_metrics (company_id) VALUES ($1) ON CONFLICT DO NOTHING', [newCompanyId]).catch(() => {});
           await client.query('COMMIT');
           return createdUser;
         } catch (provErr) {
           await client.query('ROLLBACK').catch(() => {});
           throw provErr;
         } finally {
           client.release();
         }
       });
     }

     if (user.status && user.status !== 'active') {
       const err = new Error('Account is suspended or deactivated');
       err.statusCode = 403;
       throw err;
     }

     return runWithTenantContext(user.company_id, async () => {
       const compRes = await pool.query('SELECT id, name, slug, logo_url, plan FROM companies WHERE id = $1', [user.company_id]);
       const company = compRes.rows[0] || { name: 'Markova OS', plan: 'starter' };

       const permRes = await pool.query(
         `SELECT p.action FROM permissions p
          JOIN role_permissions rp ON p.id = rp.permission_id
          JOIN user_roles ur ON rp.role_id = ur.role_id
          WHERE ur.user_id = $1`,
         [user.id]
       ).catch(() => ({ rows: [] }));
       const permissions = permRes.rows.map((r) => r.action);
       if ((user.role || '').toLowerCase() === 'owner' && !permissions.includes('*')) {
         permissions.unshift('*');
       }

       const sessionId = uuidv4();
       const refreshToken = crypto.randomBytes(40).toString('hex');
       const refreshTokenHash = sha256Hex(refreshToken);
       const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);
       const pver = user.permissions_version || user.pver || 1;

       await pool.query(
         `INSERT INTO sessions (id, user_id, company_id, device_info, ip_address, expires_at, refresh_token_hash, family_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
         [
           sessionId,
           user.id,
           user.company_id,
           { userAgent: req.headers?.['user-agent'], authSource: 'supabase_exchange' },
           req.ip || '127.0.0.1',
           refreshExpiresAt.toISOString(),
           refreshTokenHash,
           sessionId,
         ]
       );

       const token = signTenantJwt({
         userId: user.id,
         email: user.email,
         companyId: user.company_id,
         name: user.name,
         role: user.role,
         sessionId,
         pver,
         permissions,
         subscriptionPlan: company.plan || 'starter',
       });

       return {
         success: true,
         token,
         refreshToken,
         user: {
           id: user.id,
           company_id: user.company_id,
           company_name: company.name,
           company_slug: company.slug,
           company_logo: company.logo_url,
           name: user.name,
           email: user.email,
           role: user.role,
           permissions,
         },
       };
     });
   }
   ```
   And have `app.post(['/api/auth/exchange-supabase', '/v1/auth/exchange-supabase'], ...)` call `const supaClaims = await verifyUpstreamSupabaseToken(upstreamToken); const result = await provisionOrResolveSupabaseUser(supaClaims, req); return res.json(result);` (returning `err.statusCode || 401` on error).

2. **Fix `POST /v1/auth/switch-workspace` (`L1350–1408` — `BUG-02`):**
   Replace the handler so it enforces Valkey `MGET` revocation/suspension/`pver`, verifies membership via `public.auth_verify_workspace_membership($1::uuid, $2::uuid)` (NEVER mutating `users.company_id` across tenants!), resolves role permissions inside `runWithTenantContext(m.company_id, ...)`, creates a tenant-scoped session, and signs via `signTenantJwt(...)`:
   ```js
   app.post(['/api/auth/switch-workspace', '/v1/auth/switch-workspace'], async (req, res) => {
     const authHeader = req.headers.authorization;
     if (!authHeader || !authHeader.startsWith('Bearer ')) {
       return res.status(401).json({ error: 'Authentication required' });
     }
     const { targetCompanyId } = req.body || {};
     if (!targetCompanyId) return res.status(400).json({ error: 'targetCompanyId is required' });

     try {
       const decoded = verifyMarkovaJwt(authHeader.slice(7).trim(), { audience: 'markova-tenant' });
       const userId = decoded.sub || decoded.userId;
       const oldSid = decoded.sid || decoded.sessionId;
       const tokenPver = typeof decoded.pver === 'number' ? decoded.pver : null;

       if (redisClient.isReady) {
         const [revNew, revLegacy, suspended, pverStr] = await redisClient.mGet([
           oldSid ? `revoked_sid:${oldSid}` : '__noop_1__',
           oldSid ? `session_revoked:${oldSid}` : '__noop_2__',
           `user_suspended:${userId}`,
           `user_pver:${userId}`,
         ]);
         if (revNew || revLegacy) return res.status(401).json({ error: 'Session has been revoked', code: 'SESSION_REVOKED' });
         if (suspended) return res.status(401).json({ error: 'User account has been suspended', code: 'USER_SUSPENDED' });
         if (tokenPver !== null && pverStr !== null && Number(pverStr) > tokenPver) {
           return res.status(401).json({ error: 'Permissions updated. Please refresh your session.', code: 'PERMISSIONS_STALE' });
         }
       }

       const memRes = await pool.query(
         'SELECT * FROM public.auth_verify_workspace_membership($1::uuid, $2::uuid)',
         [userId, targetCompanyId]
       );
       if (memRes.rows.length === 0) {
         return res.status(403).json({ error: 'Forbidden: Not an active member of target workspace' });
       }

       const m = memRes.rows[0];
       return runWithTenantContext(m.company_id, async () => {
         let permissions = [];
         if ((m.role || '').toLowerCase() === 'owner') {
           permissions = ['*'];
         } else {
           const fallbackPermRes = await pool.query(
             `SELECT p.action
              FROM permissions p
              JOIN role_permissions rp ON p.id = rp.permission_id
              JOIN roles r ON rp.role_id = r.id
              WHERE LOWER(r.name) = LOWER($1) AND (r.company_id = $2 OR r.company_id IS NULL)`,
             [m.role, m.company_id]
           );
           permissions = fallbackPermRes.rows.map((r) => r.action);
         }

         const sessionId = uuidv4();
         const refreshToken = crypto.randomBytes(40).toString('hex');
         const refreshTokenHash = sha256Hex(refreshToken);
         const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000);

         await pool.query(
           `INSERT INTO sessions (id, user_id, company_id, device_info, ip_address, expires_at, refresh_token_hash, family_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
           [
             sessionId,
             userId,
             m.company_id,
             { userAgent: req.headers['user-agent'], authSource: 'switch_workspace' },
             req.ip || '127.0.0.1',
             refreshExpiresAt.toISOString(),
             refreshTokenHash,
             sessionId,
           ]
         );

         const token = signTenantJwt({
           userId,
           email: m.user_email,
           companyId: m.company_id,
           name: m.user_name,
           role: m.role,
           sessionId,
           pver: m.pver || 1,
           permissions,
           subscriptionPlan: m.plan || 'starter',
         });

         return res.json({
           success: true,
           token,
           refreshToken,
           user: {
             id: userId,
             company_id: m.company_id,
             company_name: m.company_name,
             company_slug: m.company_slug,
             name: m.user_name,
             email: m.user_email,
             role: m.role,
             permissions,
           },
         });
       });
     } catch (err) {
       return res.status(401).json({ error: 'Invalid authentication token' });
     }
   });
   ```

3. **Fix `GET /v1/workspace/:slug` & `POST /v1/auth/workspace-login` (`L3007–3200` — `BUG-02`):**
   - In `GET /v1/workspace/:slug`: replace `SELECT id, name, slug, logo_url, status FROM companies WHERE LOWER(slug) = LOWER($1) LIMIT 1` with `SELECT * FROM public.auth_lookup_company_by_slug($1)`.
   - In `POST /v1/auth/workspace-login`:
     - Resolve workspace via `const companyRes = await pool.query('SELECT * FROM public.auth_lookup_company_by_slug($1)', [cleanSlug]);`.
     - Check Redis lockout (`if (attempts && parseInt(attempts, 10) >= 5) { res.setHeader('Retry-After', '900'); return res.status(429).json(...); }`).
     - Resolve user via `const userRes = await pool.query('SELECT * FROM public.auth_lookup_user_by_email($1)', [cleanEmail]);`.
     - Verify workspace membership: if `user.company_id !== company.id`, check `const memCheck = await pool.query('SELECT * FROM public.auth_verify_workspace_membership($1::uuid, $2::uuid)', [user.id, company.id]);` — if empty, return `403` with `code: 'CROSS_ORG_ACCESS_DENIED'`, otherwise use `effectiveRole = memCheck.rows[0].role`!
     - Verify `bcrypt.compare(password, user.password_hash)`.
     - Wrap Steps 5–8 inside `return runWithTenantContext(company.id, async () => { ... })`:
       - Remove `|| (user.role || '').toLowerCase() === 'superadmin'` (only `'owner'` gets `'*'`).
       - Insert into `sessions` using **`refresh_token_hash` (`sha256Hex(refreshToken)`) + `family_id` (`sessionId`)** (NOT non-existent `refresh_token`!).
       - Sign JWT via **`signTenantJwt({ userId: user.id, email: user.email, companyId: company.id, name: user.name, role: effectiveRole, sessionId, pver: user.permissions_version || 1, permissions, subscriptionPlan: company.plan || 'starter' })`**!
       - Insert `WORKSPACE_LOGIN` into `audit_logs` (`company_id = company.id`).

---

### Step 2.5 — Fix `SH-03` in `services/orchestrator/main.py`

1. **Remove cloud `edge`/`edge_tts` from `DOMESTIC_ALLOWED_PROVIDERS` (`L4020`):**
   ```python
   DOMESTIC_ALLOWED_PROVIDERS = frozenset({
       "hasab", "addisai", "vllm", "ollama", "local", "freeswitch_sip",
   })
   ```
   *(Matches `docs/insa/data_residency.md`: `Edge TTS` is a Profile 1 cloud provider, NOT a sovereign domestic/local adapter.)*

2. **Upgrade `/ws/flow-monitor/{company_id}` (`L2001–2035`) to Canonical `RS256` JWKS + Valkey Revocation:**
   Add a cached RS256 JWKS helper right above `@app.websocket("/ws/flow-monitor/{company_id}")`:
   ```python
   _WS_JWKS_CACHE: Dict[str, Any] = {"keys": {}, "fetched_at": 0.0}


   async def _verify_ws_tenant_jwt(token: str) -> Dict[str, Any]:
       import jwt as pyjwt
       from jwt.algorithms import RSAAlgorithm

       unverified_hdr = pyjwt.get_unverified_header(token)
       if unverified_hdr.get("alg") != "RS256":
           raise ValueError("RS256 token required")
       kid = unverified_hdr.get("kid")

       now = time.time()
       keys_map: Dict[str, Any] = _WS_JWKS_CACHE["keys"]
       if not keys_map or (kid and kid not in keys_map) or (now - _WS_JWKS_CACHE["fetched_at"] > 300):
           jwks_uri = (
               os.getenv("JWKS_URI")
               or f"{os.getenv('AUTH_SERVICE_URL', 'http://auth-service:5001')}/v1/auth/.well-known/jwks.json"
           )
           async with httpx.AsyncClient(timeout=4.0) as hc:
               resp = await hc.get(jwks_uri)
               resp.raise_for_status()
               jwks_data = resp.json()
           new_map: Dict[str, Any] = {}
           for jwk_item in jwks_data.get("keys", []):
               if jwk_item.get("kty") == "RSA" and jwk_item.get("kid"):
                   new_map[jwk_item["kid"]] = RSAAlgorithm.from_jwk(json.dumps(jwk_item))
           if new_map:
               _WS_JWKS_CACHE["keys"] = new_map
               _WS_JWKS_CACHE["fetched_at"] = now
               keys_map = new_map

       pub_key = keys_map.get(kid) if kid else (next(iter(keys_map.values())) if keys_map else None)
       if not pub_key:
           raise ValueError("Unable to resolve signing key from JWKS")

       claims = pyjwt.decode(
           token,
           pub_key,
           algorithms=["RS256"],
           audience="markova-tenant",
       )

       sid = claims.get("sid") or claims.get("sessionId")
       uid = claims.get("sub") or claims.get("userId")
       token_pver = claims.get("pver")
       if redis_client and not REDIS_DEGRADED and (sid or uid):
           rev_new, rev_leg, susp, pver_str = await redis_client.mget([
               f"revoked_sid:{sid}" if sid else "__noop_1__",
               f"session_revoked:{sid}" if sid else "__noop_2__",
               f"user_suspended:{uid}" if uid else "__noop_3__",
               f"user_pver:{uid}" if uid else "__noop_4__",
           ])
           if rev_new or rev_leg or susp:
               raise ValueError("Session revoked or user suspended")
           if isinstance(token_pver, int) and pver_str is not None and int(pver_str) > token_pver:
               raise ValueError("Permissions stale")

       return claims
   ```
   And update `websocket_endpoint`:
   ```python
   @app.websocket("/ws/flow-monitor/{company_id}")
   async def websocket_endpoint(websocket: WebSocket, company_id: str):
       token = websocket.query_params.get("token") or websocket.query_params.get("access_token")
       if not token or len(token.split(".")) != 3:
           await websocket.close(code=4401)
           return
       try:
           comp_uuid = str(uuid.UUID(company_id))
       except ValueError:
           await websocket.close(code=4403)
           return
       try:
           payload = await _verify_ws_tenant_jwt(token)
           claim_company = payload.get("companyId") or payload.get("company_id")
           if not claim_company or str(uuid.UUID(str(claim_company))) != comp_uuid:
               await websocket.close(code=4403)
               return
       except Exception as ex:
           logger.warning("websocket_flow_monitor_auth_rejected", error=str(ex))
           await websocket.close(code=4401)
           return

       await manager.connect(websocket, comp_uuid)
       try:
           while True:
               await websocket.receive_text()
       except WebSocketDisconnect:
           manager.disconnect(websocket, comp_uuid)
   ```

3. **Harden `preview_voice` (`L4687–4726`) with `(agent_id, company_id)` Ownership (`404`) & `DATA_RESIDENCY_MODE` (`403`):**
   ```python
   @app.post("/api/agents/{agent_id}/voice-preview")
   @app.post("/v1/agents/{agent_id}/voice-preview")
   async def preview_voice(agent_id: str, request: Request):
       company_id = _tenant_id(request)
       try:
           agent_uuid = uuid.UUID(agent_id)
       except ValueError as exc:
           raise HTTPException(status_code=400, detail="Invalid agent_id UUID") from exc

       if not db_pool:
           raise HTTPException(status_code=503, detail="Database unavailable")
       agent_row = await db_pool.fetchrow(
           "SELECT id FROM agents WHERE id = $1 AND company_id = $2",
           agent_uuid,
           uuid.UUID(company_id),
       )
       if not agent_row:
           raise HTTPException(status_code=404, detail="Agent not found")

       body = await request.json()
       text = body.get("text", "Hello, this is a test.")
       voice_provider = str(body.get("voice_provider", "edge") or "edge").strip()
       voice_id = body.get("voice_id", "en-US-JennyNeural")

       residency_enforced = DATA_RESIDENCY_MODE or os.getenv("DATA_RESIDENCY_MODE", "").lower() == "true"
       if residency_enforced and voice_provider.lower() not in DOMESTIC_ALLOWED_PROVIDERS:
           logger.error("DATA_RESIDENCY_VIOLATION", company_id=company_id, provider_type="voice", provider_name=voice_provider)
           raise HTTPException(status_code=403, detail="Forbidden: External voice provider blocked by DATA_RESIDENCY_MODE")
   ```
   *(Keep lines `4697–4725` right below it unchanged.)*

---

## 3. PHASE B — EXTEND `scripts/security/run_stage2_adversarial_audit.py` WITH `ADV-09` .. `ADV-14` (`14/14` GATES)

Append `ADV-09` through `ADV-14` inside `scripts/security/run_stage2_adversarial_audit.py` (updating final banner to `ALL {len(passed)}/14 STAGE 2 + 2.1 ADVERSARIAL RED-TEAM GATES PASSED`):

1. **`ADV-09` (`SH-01` Case-Sensitivity & Multi-Slash Bypass Attempts):**
   - As `viewer_a`, send:
     - `POST /API/tools` (`{"name":"hack","webhook_url":"https://example.com","method":"POST"}`) -> **`403`**
     - `DELETE /API/builder/agents/{AGENT_A1_ID}` -> **`403`**
     - `DELETE /V1/agents/{AGENT_A1_ID}` -> **`403`**
     - `POST //api/tools` (`{"name":"hack","webhook_url":"https://example.com","method":"POST"}`) -> **`403`**
     - `POST //v1/tools` (`{"name":"hack","webhook_url":"https://example.com","method":"POST"}`) -> **`403`**
   - Send `GET /V1/admin/companies` WITHOUT `cf-access-jwt-assertion` (even with `Bearer <pa_token>`) -> Assert **`403`** (`Zero Trust Network Access required`)!
2. **`ADV-10` (`SH-02` `/v1/keys/verify` Block & `PATCH /v1/keys/:id/revoke` Working):**
   - As `owner_a`, send `POST /v1/keys/verify` and `POST /V1/keys/verify` with `{"apiKey":"mk_test_123"}` -> Assert **both return `403`**!
   - As `owner_a`, create a key `POST /v1/keys` (`{"name":"stage21-key","environment":"test"}`) -> Assert **`201`**, capture `key_id` and `raw_key`.
   - Assert `raw_key` works on `GET /v1/agents` (`x-api-key: <raw_key>`, `x-markova-env: live` on `POST /api/agents/{AGENT_A1_ID}/test-call` -> Assert **`403` sandbox guard**!).
   - As `viewer_a`, call `PATCH /v1/keys/{key_id}/revoke` -> Assert **`403`**.
   - As `owner_a`, call `PATCH /v1/keys/{key_id}/revoke` -> Assert **`200`** (`status == "revoked"`), then `DELETE /v1/keys/{key_id}` -> Assert **`200`**.
3. **`ADV-11` (`SH-03` `/ws/flow-monitor` RS256 + Cross-Tenant Block + `voice-preview` Ownership & Residency):**
   - Inside `orchestrator` container (`python -c` using `websockets`):
     - Connect `ws://127.0.0.1:6000/ws/flow-monitor/{TENANT_A_ID}?token=forged.hs256.tok` -> Assert closed with code **`4401`**!
     - Connect `ws://127.0.0.1:6000/ws/flow-monitor/{TENANT_A_ID}?token={owner_b_token}` -> Assert closed with code **`4403`**!
     - Connect `ws://127.0.0.1:6000/ws/flow-monitor/{TENANT_A_ID}?token={owner_a_token}` -> Assert connection succeeds cleanly!
   - As `owner_b`, send `POST /v1/agents/{AGENT_A1_ID}/voice-preview` (`{"text":"hi","voice_provider":"edge"}`) -> Assert **`404`**!
   - Verify `DATA_RESIDENCY_MODE=true` blocks `edge` on `preview_voice` with **`403`**!
4. **`ADV-12` (`BUG-01` `exchange-supabase` Pre-Tenant Lookup & Auto-Provisioning Under `markova_app` `FORCE RLS`):**
   - Export `provisionOrResolveSupabaseUser` (or test via `docker exec markova-sec-auth-service-1 node -e` against live `pgbouncer:6432` as `markova_app` under `FORCE RLS`!) OR run an inline `auth-service` probe with `SUPABASE_JWT_SECRET` set temporarily in-process (`AUTH_MODE=hybrid`) calling `http://127.0.0.1:5001/v1/auth/exchange-supabase` for BOTH:
     1. Existing `owner_a@tenant-a.test` -> Assert **`200`** and `user.company_id == TENANT_A_ID`!
     2. Brand-new `oauth_new_stage21@tenant-new.test` -> Assert **`200`**, auto-provisions isolated company + user + session under `markova_app` `FORCE RLS`, and returns a valid `RS256` token accepted by `GET http://127.0.0.1:18000/v1/users/me`! (Clean up the test company afterward via `psql_migrator`.)
5. **`ADV-13` (`BUG-02` Workspace Slug Lookup, Workspace Login & Multi-Org Workspace Switcher Under `FORCE RLS`):**
   - `GET /v1/workspace/abyssinia-demo-bank` -> Assert **`200`** and `workspace.id == TENANT_A_ID`!
   - `POST /v1/auth/workspace-login` with `{"slug":"abyssinia-demo-bank","email":"owner_b@tenant-b.test","password":"TenantB_TestOnly!2026"}` -> Assert **`403`** (`CROSS_ORG_ACCESS_DENIED`)!
   - `POST /v1/auth/workspace-login` with `{"slug":"abyssinia-demo-bank","email":"owner_a@tenant-a.test","password":"TenantA_TestOnly!2026"}` -> Assert **`200`**, verify returned `token` works on `GET /v1/users/me` (`200`), AND verify returned `refreshToken` rotates cleanly on `POST /v1/auth/refresh` (`200`)!
   - Temporarily insert `(OWNER_A_ID, TENANT_B_ID, 'admin', 'active')` into `public.user_companies`, call `POST /v1/auth/switch-workspace` (`{"targetCompanyId": TENANT_B_ID}`) with `hdr_owner_a` -> Assert **`200`**, `user.company_id == TENANT_B_ID`, verify switched token sees Tenant B on `GET /v1/users/me`, verify `SELECT company_id FROM public.users WHERE id = OWNER_A_ID` is STILL `TENANT_A_ID`, then delete the temporary `user_companies` row!
6. **`ADV-14` (`BUG-03` Platform Admin `/v1/admin/agents` & `/v1/admin/clients` Under `FORCE RLS`):**
   - As `secops@markova-ops.test` (`pa_hdr`), call `GET /v1/admin/agents` -> Assert **`200`** and `len(r.json()) >= 2`!
   - Call `GET /v1/admin/clients` -> Assert **`200`** and `len(r.json()) >= 5`!

---

## 4. PHASE C — EXECUTION, LIVE VERIFICATION, REPORT UPDATE, TEARDOWN & PUSH

1. **Pre-Docker Syntax & Unit Gate:**
   ```powershell
   node --check services/auth-service/server.js; if ($LASTEXITCODE -ne 0) { exit 1 }
   node --check services/tenant-service/server.js; if ($LASTEXITCODE -ne 0) { exit 1 }
   npm --prefix services/api-gateway run build; if ($LASTEXITCODE -ne 0) { exit 1 }
   python -m py_compile services/orchestrator/main.py scripts/security/run_stage2_adversarial_audit.py; if ($LASTEXITCODE -ne 0) { exit 1 }
   node scripts/security/run_node_security_tests.js; if ($LASTEXITCODE -ne 0) { exit 1 }
   python scripts/security/run_p0_security_tests.py; if ($LASTEXITCODE -ne 0) { exit 1 }
   ```
2. **Sequential Disk-Safe Docker Build & Boot (`Profile B`):**
   ```powershell
   foreach ($svc in @('db-migrator','auth-service','tenant-service','tool-engine','agent-builder','knowledge-service','orchestrator','api-gateway')) {
     Write-Host "=== Building $svc ==="
     docker compose -p markova-sec -f docker-compose.security-test.yml build $svc
     if ($LASTEXITCODE -ne 0) { exit 1 }
     docker image prune -f | Out-Null
   }
   docker builder prune -f | Out-Null
   docker compose -p markova-sec -f docker-compose.security-test.yml --profile full up -d --wait --wait-timeout 180
   if ($LASTEXITCODE -ne 0) { exit 1 }
   ```
3. **Run BOTH Live Verification Suites (`12/12` Stage 1 + `14/14` Stage 2/2.1 = `26/26` Live Gates):**
   ```powershell
   python -u scripts/security/run_live_profile_b_tests.py; if ($LASTEXITCODE -ne 0) { exit 1 }
   python -u scripts/security/run_stage2_adversarial_audit.py; if ($LASTEXITCODE -ne 0) { exit 1 }
   ```
4. **Update Readiness Report (`docs/insa/INSA_PRE_CERTIFICATION_READINESS_REPORT.md` + mirror to `artifacts/`):**
   - Update gate counts to **`26/26` live `Profile B` gates (`12/12` `SEC-TC-01..31` + `14/14` `ADV-01..14`)** and add a Section `3.1 Stage 2.1 Forensic Audit Delta Findings Closed (SH-01..SH-03 & BUG-01..BUG-03)` table documenting closure of all 6 items.
5. **Full Clean Teardown, Production Builds, Logs, Commit & Push:**
   ```powershell
   docker compose -p markova-sec -f docker-compose.security-test.yml --profile full down --volumes --remove-orphans
   docker rmi markova-sec-orchestrator:latest markova-sec-api-gateway:latest markova-sec-knowledge-service:latest markova-sec-tenant-service:latest markova-sec-auth-service:latest markova-sec-agent-builder:latest markova-sec-tool-engine:latest markova-sec-db-migrator:latest
   docker image prune -f | Out-Null
   Get-PSDrive C, D | Select-Object Name, @{N='FreeGB';E={[math]::Round($_.Free/1GB,2)}}
   npm --prefix services/api-gateway run build; if ($LASTEXITCODE -ne 0) { exit 1 }
   npm --prefix apps/client-dashboard run build; if ($LASTEXITCODE -ne 0) { exit 1 }
   npm --prefix apps/admin-dashboard run build; if ($LASTEXITCODE -ne 0) { exit 1 }
   ```
   - Prepend Stage 2.1 entry to `.agents/errors_and_learnings.md`, append `### Turn 99` to `.agents/skills/Memory/memory.md`, verify `git diff --cached --name-only` contains **0** `.env*`/`*.pem`/`*.key`/`*.db`/`ai call center/` files, commit on `feat/markova-os-v1-hardening`, and `git push origin feat/markova-os-v1-hardening`.
