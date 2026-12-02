# MARKOVA OS V1 — STAGE 2 MASTER EXECUTION & RED-TEAM IMPLEMENTATION PLAN (FOR GEMINI 4 NEON)

**Author / Architect ("The Mind"):** Principal Application Security Architect & INSA Lead VAPT Auditor  
**Executor ("The Hand"):** Gemini 4 Neon  
**Target Branch:** `feat/markova-os-v1-hardening` *(NEVER touch `main`; NEVER touch `ai call center/`)*  
**Prerequisite Commit:** `3dff722` (`Stage 1` complete — `12/12` `Profile B` gates green, `0` High/Critical CVEs, `0` Supabase `ERROR`s)

---

## 0. MANDATORY OPERATING RULES FOR NEON (READ BEFORE RUNNING ANY TOOL)

1. **Workspace Rules (`.agents/AGENTS.md` — ZERO EXCEPTIONS):**
   - **Step 0.1 (Turn Start):** Read the tail (`StartLine: 8200`) of `d:\Projects\Markova Projects\Markova Ai Call Center\.agents\skills\Memory\memory.md` and top 60 lines of `d:\Projects\Markova Projects\Markova Ai Call Center\.agents\errors_and_learnings.md`.
   - **Step 0.2 (Error Logging):** Prepend a comprehensive `[2026-12-02] Stage 2 Adversarial Red-Team Remediations (RT-01..RT-10) & Pre-INSA Mock Certification` entry to `.agents/errors_and_learnings.md` before finishing.
   - **Step 0.3 (Turn End — NON-NEGOTIABLE):** Append the exact `<USER_REQUEST>` and your full response to `.agents/skills/Memory/memory.md` as `### Turn [N]` (next sequential turn after `Turn 95`), then commit & push so `git status` is clean.
2. **Strict Disk-Space Survival Protocol (`C:` has `~3.8 GB` free; `D:` has `~1.2 GB` free):**
   - Docker Engine already lives on `D:\DockerWSL` (`7.98 GB` pre-allocated `docker_data.vhdx` with base images `pgvector/pgvector:pg15`, `edoburu/pgbouncer:v1.23.1-p3`, `valkey/valkey:8-alpine`, `node:22-alpine`, `python:3.11-slim-bookworm` already cached inside it).
   - **NEVER** write scratch files, worktrees, SBOMs, or Strix runs to `C:`. Keep worktrees on `D:\DockerWSL\strix-wt` and reports/SBOMs in `d:\Projects\Markova Projects\Markova Ai Call Center\artifacts\`.
   - Build Docker images **one service at a time** (never `compose build` all 8 in parallel over Wi-Fi), run `docker image prune -f` and `docker builder prune -f` immediately after building, and **ALWAYS** tear down `markova-sec` containers + `docker rmi` the 8 `markova-sec-*:latest` images at the end of Stage 2 (keeping the 5 base images cached).
3. **Zero Unapproved Scope Creep:**
   - Do **NOT** modify `package.json` dependency versions unless `npm audit --omit=dev --audit-level=high` reports a new CVE.
   - Do **NOT** touch `ai call center/` (`markova-ai-backend-us` playground) or `_quarantine/v2-backlog/`.
   - Execute every code edit in **Section 2** verbatim before booting Docker so you only build each affected service **once**.

---

## 1. PRE-ANALYZED STAGE 2 ADVERSARIAL RED-TEAM FINDINGS (`RT-01` .. `RT-10`)

During deep white-box adversarial review of commit `3dff722`, the following **10 subtle vulnerabilities and compliance parity gaps** were uncovered across the V1 codebase and `docs/insa/*`. You must remediate **all 10** in Phase A before running the live Stage 2 certification audit in Phase B:

| ID | Severity | Component & Exact Lines | Adversarial Vulnerability / Audit Gap | Mandatory Fix |
| :--- | :--- | :--- | :--- | :--- |
| **`RT-01`** | **CRITICAL** | `services/api-gateway/src/auth.middleware.ts` (`L522`) & `app.controller.ts` (`L18–86`) | **OWASP API5:2023 Broken Function-Level Authorization via Legacy `/api/*` Prefix Bypass:** `ROUTE_PERMISSION_MAP` only inspected `path.startsWith('/v1/')`. A read-only `viewer` blocked (`403`) on `DELETE /v1/agents/:id`, `POST /v1/tools`, `POST /v1/knowledge/sources`, or `POST /v1/keys` could bypass RBAC completely by calling `/api/builder/agents/:id`, `/api/tools`, `/api/knowledge/sources`, or `/api/tenant/keys` because downstream services rely on gateway RBAC. | Add `normalizePathForRbac(path)` mapping all `/api/*` routes to canonical `/v1/*` paths, block external calls to internal `/api/tenant/keys/verify`, add explicit `release-barge-in`/`barge-status`/`transfer` rules, and enforce `ROUTE_PERMISSION_MAP` on **both** `/v1/*` and `/api/*`. |
| **`RT-02`** | **CRITICAL** | `services/orchestrator/main.py` (`L3766–3817`, `L4623–4734`) | **Cross-Tenant Agent Deploy & Test-Call Hijack IDOR + Fail-Open `_tenant_id`:** (1) `_tenant_id()` accepted `Bearer demo-token` with arbitrary `x-company-id` in non-prod; (2) `deploy_agent`, `preview_voice`, and `create_test_call` swallowed `_tenant_id()` `401`/`403` errors via `except Exception:`; (3) `deploy_agent` and `create_test_call` never verified `SELECT * FROM agents WHERE id = $1 AND company_id = $2`, letting Tenant B overwrite Tenant A's live Redis agent prompt or open a test WebSocket against Tenant A's agent. | Harden `_tenant_id()` via `internal_auth.verify_internal_request` (`60s` replay window, multi-secret rotation, zero `demo-token` arbitrary tenant spoof), remove `except Exception:` auth swallowing, and enforce PostgreSQL `(agent_id, company_id)` ownership (`404` if not owned). |
| **`RT-03`** | **HIGH** | `services/orchestrator/main.py` (`L4188–4262`) | **Cross-Tenant Live Call Barge-In / Release / Status Hijack IDOR:** `trigger_call_barge_in` swallowed `_tenant_id()` errors, `release_call_barge_in` and `get_call_barge_status` did not call `_tenant_id()` at all, and none verified `SELECT id FROM calls WHERE id = $1 AND company_id = $2` — letting Tenant B interrupt or inspect Tenant A's live calls. | Require `company_id = _tenant_id(request)` + `SELECT id FROM calls WHERE id = $1 AND company_id = $2` (`404` if not owned) on all three barge endpoints. |
| **`RT-04`** | **HIGH** | `services/tenant-service/server.js` (`L278–495`) & `025_activate_force_rls.sql` | **Hardcoded Fallback Secret, Tenant `'admin'` Role Confusion & Dev Header Bypass in `adminGuard` + `FORCE RLS` Admin Queries:** `ADMIN_ROLES` included tenant `'admin'` & `'DEVELOPER'`; `adminGuard` had fallback `'markova-service-auth-secret-change-in-prod'`, `HS256` verification, and an unauthenticated `NODE_ENV !== 'production'` `x-role` header bypass. Also `/api/admin/companies` & `/api/admin/stats` returned `0` rows under `markova_app` `FORCE RLS`. | Restrict `PLATFORM_OPERATOR_ROLES` strictly to `SUPER_ADMIN`, `PLATFORM_ADMIN`, `BILLING_ADMIN`, `SUPPORT_ADMIN`; verify `x-gateway-sig` (`60s` window) via `serviceAuth._resolveSecrets()` + `x-admin-role` ONLY; add `SECURITY DEFINER` platform-operator summary RPCs in `025_activate_force_rls.sql` + `runWithTenantContext` on mutations. |
| **`RT-05`** | **HIGH** | `services/auth-service/server.js` (`L1852–1915`) | **`authenticateUser` Missing `aud: 'markova-tenant'`, Multi-`kid` Verification, Valkey `<50ms` `MGET` Revocation & Legacy `HS256` Fallback:** Verified only single `PUBLIC_KEY` without `audience: 'markova-tenant'`, missed `revoked_sid:{sid}` / `user_suspended:{uid}` / `user_pver:{uid}`, and kept a legacy `HS256` fallback referencing `'superadmin'`. | Use `verifyMarkovaJwt(token, { audience: 'markova-tenant' })`, enforce Valkey `MGET` (`revoked_sid`, `session_revoked`, `user_suspended`, `user_pver`), delete the legacy `HS256` fallback, and wrap `next()` in `runWithTenantContext`. |
| **`RT-06`** | **MEDIUM** | `services/orchestrator/main.py` (`L4040–4116`, `L2921–2935`) | **`/v1/providers` Key Fragment Leak, Unscoped Ciphertext & `DATA_RESIDENCY_MODE` Enforcement:** `GET /v1/providers` leaked first 4 chars (`api_key[:4]...`), `PUT /v1/providers` used legacy unscoped `crypto.encrypt` instead of `v1:gcm:` HKDF `encrypt_tenant_secret(company_id, ...)` and allowed overwriting secrets with `"••••"` masks, and `DATA_RESIDENCY_MODE=true` did not reject non-domestic providers with `403` + `DATA_RESIDENCY_VIOLATION` audit log as documented in `docs/insa/data_residency.md`. | Upgrade `/v1/providers` to `encrypt_tenant_secret` / `decrypt_tenant_secret`, mask strictly as `••••<last4>`, reject masked placeholder overwrites (`400`), and enforce `DATA_RESIDENCY_MODE=true` domestic provider allowlist (`403` + `DATA_RESIDENCY_VIOLATION` in `structlog` & `audit_logs`). |
| **`RT-07`** | **MEDIUM** | `services/orchestrator/main.py` (`L4393–4605`) & `adapters/knowledge_adapter.py` (`L105`) | **Unauthenticated Quarantined V2 Routes, Broken SQL in `/twilio/message`, Non-Constant-Time `verify-chain` & Broken `kc.source_id` Join:** `/api/capabilities`, `/api/crew/status`, and `/api/crew/test-flow` exposed quarantined V2 code and raw `str(e)` errors without auth; `/twilio/message` had invalid `VALUES (, , , , NOW(), NOW())`; `/admin/audit/verify-chain` used `sig != service_secret` without recomputing SHA-256 `chain_hash`; `knowledge_adapter.py` joined non-existent `kc.source_id`. | Remove the 3 unauthenticated V2 endpoints (`404`), fix `/twilio/message` SQL parameters, harden `/admin/audit/verify-chain` with `verify_internal_request` + real SHA-256 `chain_hash` recomputation, and join via `knowledge_documents` in `knowledge_adapter.py`. |
| **`RT-08`** | **MEDIUM** | `services/api-gateway/src/proxy.util.ts` (`L99–120`) | **OWASP API8:2023 Internal Hostname/IP Disclosure on `502 Bad Gateway`:** Returned `Upstream service at http://tenant-service:5002...` and raw `ECONNREFUSED 172.18.0.x` in client JSON error bodies. | Log upstream URL/error server-side only; return generic `{"statusCode": 502, "error": "Bad Gateway", "message": "Upstream service temporarily unavailable."}` to clients. |
| **`RT-09`** | **MEDIUM** | `docs/insa/audit_log_schema.md`, `docs/insa/privacy_impact.md`, `docs/insa/PRE_CERTIFICATION_REDTEAM_BRIEF.md` | **INSA Documentation vs. Live Database Exact String Parity:** `audit_log_schema.md` wrote `ADMIN_IMPERSONATE_ISSUED` / `ADMIN_IMPERSONATE_REDEEMED` while DB stores `IMPERSONATE_CODE_ISSUED` / `IMPERSONATE_SESSION_REDEEMED` (plus `TOOL_RBAC_DENIED`, `TOOL_SSRF_BLOCKED`, `USER_LOGIN`); `privacy_impact.md` mentioned non-existent `calls.transcript` / `calls.summary` columns; `PRE_CERTIFICATION_REDTEAM_BRIEF.md` still showed pre-Stage-1 Supabase status. | Update all 3 files so 100% of column names, event strings, and live Supabase advisor statuses match reality byte-for-byte. |
| **`RT-10`** | **QA / VAPT** | `artifacts/sbom/`, `strix 1.7.0`, `artifacts/INSA_PRE_CERTIFICATION_READINESS_REPORT.md` | **Formal Pre-INSA Deliverables Missing:** Need CycloneDX SBOM JSONs, per-service `npm audit --omit=dev --audit-level=high` pass matching `.github/workflows/security.yml`, `run_stage2_adversarial_audit.py` (`ADV-01..08`), Strix `1.7.0` verification, and final `INSA_PRE_CERTIFICATION_READINESS_REPORT.md` with **GO / CONDITIONAL-GO / NO-GO** verdict. | Generate SBOMs, run all automated + adversarial + Strix checks, and write the evidence-backed certification readiness report. |

---

## 2. PHASE A — EXACT SURGICAL CODE & DOC EDITS (EXECUTE ALL BEFORE DOCKER BUILD)

### Step 2.1 — Fix `RT-01` & `RT-03` (Gateway `/api/*` RBAC Normalization & Call Sub-Routes) in `services/api-gateway/src/auth.middleware.ts`

1. In `services/api-gateway/src/auth.middleware.ts`, locate lines `51–56`:
   **Target:**
   ```ts
     // Telephony, Calls, Campaigns & Providers
     { pattern: /^\/v1\/calls\/[^/]+\/barge-in$/, method: 'POST', permission: 'calls:barge' },
     { pattern: /^\/v1\/calls\/[^/]+\/recordings?$/, method: 'GET', permission: 'calls:download' },
     { pattern: /^\/v1\/calls(\/.*)?$/, method: 'GET', permission: 'calls:read' },
     { pattern: /^\/v1\/calls(\/.*)?$/, permission: 'calls:barge' },
   ```
   **Replacement:**
   ```ts
     // Telephony, Calls, Campaigns & Providers
     { pattern: /^\/v1\/calls\/[^/]+\/(barge-in|release-barge-in|transfer)$/, method: 'POST', permission: 'calls:barge' },
     { pattern: /^\/v1\/calls\/[^/]+\/barge-status$/, method: 'GET', permission: 'calls:read' },
     { pattern: /^\/v1\/calls\/[^/]+\/recordings?$/, method: 'GET', permission: 'calls:download' },
     { pattern: /^\/v1\/calls(\/.*)?$/, method: 'GET', permission: 'calls:read' },
     { pattern: /^\/v1\/calls(\/.*)?$/, permission: 'calls:barge' },
   ```

2. Add a helper function right above `const PLATFORM_ADMIN_ROLES` (around line `98`) in `services/api-gateway/src/auth.middleware.ts`:
   ```ts
   /**
    * Normalizes legacy `/api/*` paths to their canonical `/v1/*` equivalents so
    * `ROUTE_PERMISSION_MAP` enforces identical default-deny RBAC on both prefixes (RT-01).
    */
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

3. In `services/api-gateway/src/auth.middleware.ts`, update Section `6` (around lines `517–545`):
   **Target:**
   ```ts
       // 6. Default-Deny Route Allowlist & RBAC Enforcement on /v1/* (P0-SEC-009 / F-28 / SEC-TC-27)
       // Quarantined or unmapped /v1/* routes are denied with 403 for ALL tenant callers (including owner & API keys).
       const userRole = (tenantContext.role || '').toLowerCase();
       const isOwner = userRole === 'owner' || tenantContext.permissions?.includes('*');

       if (!isAdminProtectedPath && path.startsWith('/v1/')) {
         const match = ROUTE_PERMISSION_MAP.find((m) => {
           const matchesPath = m.pattern.test(path);
           const matchesMethod = !m.method || m.method === req.method.toUpperCase();
           return matchesPath && matchesMethod;
         });
   ```
   **Replacement:**
   ```ts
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

         const match = ROUTE_PERMISSION_MAP.find((m) => {
           const matchesPath = m.pattern.test(normalizedRbacPath);
           const matchesMethod = !m.method || m.method === req.method.toUpperCase();
           return matchesPath && matchesMethod;
         });
   ```

---

### Step 2.2 — Fix `RT-08` (Scrub Internal Hostname/IP Disclosure on `502` Errors) in `services/api-gateway/src/proxy.util.ts`

In `services/api-gateway/src/proxy.util.ts` (`L99–120`):
**Target:**
```ts
    proxyErrorHandler: (err, proxyRes, _next) => {
      if (proxyRes && !proxyRes.headersSent) {
        proxyRes.status(502).json({
          statusCode: 502,
          error: 'Bad Gateway',
          message: `Upstream service at ${targetUrl} is unreachable or unavailable.`,
          details: err?.message || String(err),
        });
      }
    },
  });

  return middleware(req, res, (err?: any) => {
    if (err && !res.headersSent) {
      res.status(502).json({
        statusCode: 502,
        error: 'Bad Gateway',
        message: `Upstream service at ${targetUrl} is unreachable or unavailable.`,
        details: err?.message || String(err),
      });
    }
  });
```
**Replacement:**
```ts
    proxyErrorHandler: (err, proxyRes, _next) => {
      console.error(`[proxyErrorHandler] Upstream failure (${targetUrl}):`, err?.message || err);
      if (proxyRes && !proxyRes.headersSent) {
        proxyRes.status(502).json({
          statusCode: 502,
          error: 'Bad Gateway',
          message: 'Upstream service temporarily unavailable.',
        });
      }
    },
  });

  return middleware(req, res, (err?: any) => {
    if (err) {
      console.error(`[proxyMiddleware] Upstream failure (${targetUrl}):`, err?.message || err);
      if (!res.headersSent) {
        res.status(502).json({
          statusCode: 502,
          error: 'Bad Gateway',
          message: 'Upstream service temporarily unavailable.',
        });
      }
    }
  });
```

---

### Step 2.3 — Fix `RT-04` (Platform Operator `SECURITY DEFINER` Summary RPCs & Hardened `adminGuard`) in `025_activate_force_rls.sql` & `services/tenant-service/server.js`

1. In `infrastructure/migrations/025_activate_force_rls.sql`, add two narrow read-only `SECURITY DEFINER` functions right after `public.auth_check_slug_exists` (around line `340`) and grant `EXECUTE` ONLY to `markova_app` (`REVOKE ALL FROM PUBLIC`):
   ```sql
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

   REVOKE ALL ON FUNCTION public.platform_admin_list_companies() FROM PUBLIC;
   REVOKE ALL ON FUNCTION public.platform_admin_global_stats() FROM PUBLIC;
   GRANT EXECUTE ON FUNCTION public.platform_admin_list_companies() TO markova_app;
   GRANT EXECUTE ON FUNCTION public.platform_admin_global_stats() TO markova_app;
   ```

2. In `services/tenant-service/server.js`:
   - Import `runWithTenantContext` alongside `wrapPoolWithRls`:
     `const { runWithTenantContext, wrapPoolWithRls } = require('../../kernel/identity/rls-pool');`
   - Replace `ADMIN_ROLES` and `adminGuard` (`L278–346`) with fail-closed cryptographic verification (ZERO hardcoded secret, ZERO tenant `'admin'`/`'DEVELOPER'` role confusion, ZERO `HS256`, ZERO non-prod header bypass!):
     ```js
     const PLATFORM_OPERATOR_ROLES = new Set([
       'SUPER_ADMIN',
       'PLATFORM_ADMIN',
       'BILLING_ADMIN',
       'SUPPORT_ADMIN',
     ]);

     function adminGuard(req, res, next) {
       const adminRole = String(req.headers['x-admin-role'] || '').trim().toUpperCase();
       if (!PLATFORM_OPERATOR_ROLES.has(adminRole)) {
         return res.status(403).json({ error: 'Forbidden: Platform operator privileges required' });
       }

       // 1. Signed inter-service auth header (`x-service-auth`)
       const serviceHeader = req.headers['x-service-auth'];
       if (serviceHeader && serviceHeader.startsWith('Service ')) {
         return serviceAuth.guard(req, res, () => next());
       }

       // 2. Signed API Gateway context (`x-gateway-sig` within strict 60s window)
       const sig = String(req.headers['x-gateway-sig'] || '').trim();
       const ts = String(req.headers['x-gateway-timestamp'] || '').trim();
       const tenantId = String(req.headers['x-tenant-id'] || req.headers['x-company-id'] || '').trim();
       const userId = String(req.headers['x-user-id'] || '').trim();

       if (!sig || !ts || !tenantId || !userId || !Number.isFinite(Number(ts))) {
         return res.status(401).json({ error: 'Missing signed gateway operator context' });
       }
       if (Math.abs(Date.now() - Number(ts)) > 60_000) {
         return res.status(401).json({ error: 'Gateway operator signature expired' });
       }

       const secrets = serviceAuth._resolveSecrets();
       const expectedPayload = `${tenantId}:${userId}:${ts}`;
       const matched = secrets.some((sec) => {
         const expectedSig = crypto.createHmac('sha256', sec).update(expectedPayload).digest('hex');
         return (
           sig.length === expectedSig.length &&
           /^[0-9a-fA-F]+$/.test(sig) &&
           crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expectedSig, 'hex'))
         );
       });

       if (!matched) {
         return res.status(401).json({ error: 'Invalid gateway operator signature' });
       }

       return next();
     }
     ```
   - Update `/api/admin/companies` (`GET` -> `SELECT * FROM public.platform_admin_list_companies()`, `POST` -> generate `const newId = crypto.randomUUID();` and wrap `INSERT INTO public.companies (id, name, plan, status)` in `runWithTenantContext(newId, ...)`, `PUT` & `DELETE` -> wrap in `runWithTenantContext(req.params.id, ...)`), and update `/api/admin/stats` & `/api/admin/analytics` to query `SELECT * FROM public.platform_admin_global_stats()`.

---

### Step 2.4 — Fix `RT-05` (Harden `authenticateUser` in `services/auth-service/server.js`)

In `services/auth-service/server.js` (`L1851–1915`), replace `authenticateUser` completely so it enforces `RS256` + `aud: 'markova-tenant'` + multi-`kid` verification + Valkey `<50ms` `MGET` revocation/suspension/`pver` check and removes the legacy `HS256` `'superadmin'` fallback:
```js
async function authenticateUser(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Bearer token required' });
  }

  const token = authHeader.slice(7).trim();

  try {
    const decoded = verifyMarkovaJwt(token, { audience: 'markova-tenant' });
    const uid = decoded.sub || decoded.userId;
    const sid = decoded.sid || decoded.sessionId;
    const cid = decoded.companyId || decoded.company_id;
    const tokenPver = typeof decoded.pver === 'number' ? decoded.pver : null;

    if (!uid || !cid) {
      return res.status(401).json({ error: 'Unauthorized: Incomplete tenant token claims' });
    }

    if (redisClient.isReady) {
      const [revNew, revLegacy, suspended, pverStr] = await redisClient.mGet([
        sid ? `revoked_sid:${sid}` : '__noop_1__',
        sid ? `session_revoked:${sid}` : '__noop_2__',
        `user_suspended:${uid}`,
        `user_pver:${uid}`,
      ]);
      if (revNew || revLegacy) {
        return res.status(401).json({ error: 'Session has been revoked', code: 'SESSION_REVOKED' });
      }
      if (suspended) {
        return res.status(401).json({ error: 'User account has been suspended', code: 'USER_SUSPENDED' });
      }
      if (tokenPver !== null && pverStr !== null && Number(pverStr) > tokenPver) {
        return res.status(401).json({ error: 'Permissions updated. Please refresh your session.', code: 'PERMISSIONS_STALE' });
      }
    }

    req.user = {
      userId: uid,
      companyId: cid,
      sessionId: sid,
      name: decoded.name,
      role: decoded.role || 'viewer',
      permissions: Array.isArray(decoded.permissions) ? decoded.permissions : [],
    };
    return runWithTenantContext(req.user.companyId, () => next());
  } catch (_err) {
    return res.status(401).json({ error: 'Invalid or expired authentication token' });
  }
}
```

---

### Step 2.5 — Fix `RT-02`, `RT-03`, `RT-06`, & `RT-07` in `services/orchestrator/main.py` & `services/orchestrator/adapters/knowledge_adapter.py`

1. **`_tenant_id(request)` (`services/orchestrator/main.py` `L3766–3818`):**
   Replace `_tenant_id` so it uses `internal_auth.verify_internal_request(request)` (strict 60s HMAC replay window, `SERVICE_AUTH_SECRET_PREVIOUS` rotation support, UUID validation, and ZERO `Bearer demo-token` arbitrary tenant impersonation — only permitting sandbox `00000000-0000-0000-0000-000000000000` when BOTH `NODE_ENV == "development"` AND `ENABLE_DEMO_AUTH == "true"`):
   ```python
   def _tenant_id(request: Request) -> str:
       from internal_auth import verify_internal_request
       company_id = (request.headers.get("x-company-id") or request.headers.get("x-tenant-id") or "").strip()
       auth_header = (request.headers.get("Authorization") or "").strip()

       if auth_header == "Bearer demo-token":
           is_local_dev = os.getenv("NODE_ENV", "").lower() == "development" and os.getenv("ENABLE_DEMO_AUTH", "false").lower() == "true"
           if not is_local_dev:
               raise HTTPException(status_code=401, detail="Demo authentication is disabled")
           return "00000000-0000-0000-0000-000000000000"

       if not company_id:
           raise HTTPException(status_code=401, detail="x-company-id header required")
       try:
           normalized_cid = str(uuid.UUID(company_id))
       except ValueError as exc:
           raise HTTPException(status_code=400, detail="Invalid company_id UUID") from exc

       verify_internal_request(request, expected_company_id=normalized_cid)
       from tenant_db import set_current_tenant
       set_current_tenant(normalized_cid)
       return normalized_cid
   ```
   *(Check `services/orchestrator/internal_auth.py` first with `read_file` to match its exact verification helper signature, or call `verify_internal_headers` / implement the 60s `hmac.compare_digest` check over `_get_service_secrets()` directly inside `_tenant_id` so both `x-gateway-sig` and `x-service-auth` are verified!)*

2. **`/v1/providers` (`L4040–4116` — `RT-06`):**
   - In `list_providers`: decrypt with `crypto.decrypt_tenant_secret(company_id, cfg)` (falling back to `crypto.decrypt(cfg)` for legacy rows), and mask `api_key` strictly as `f"••••{api_key[-4:]}" if len(api_key) >= 4 else "••••"` (NEVER expose `api_key[:4]`).
   - In `upsert_provider_config`:
     - Reject masked placeholder values (`if any(isinstance(v, str) and ("••••" in v or v == "***") for v in body.values()): raise HTTPException(status_code=400, detail="Masked credential placeholder cannot overwrite stored secret")`).
     - Enforce `DATA_RESIDENCY_MODE`:
       ```python
       DOMESTIC_ALLOWED_PROVIDERS = {"hasab", "addisai", "vllm", "ollama", "local", "freeswitch_sip", "edge", "edge_tts"}
       if DATA_RESIDENCY_MODE and provider_name.strip().lower() not in DOMESTIC_ALLOWED_PROVIDERS:
           logger.error("DATA_RESIDENCY_VIOLATION", company_id=company_id, provider_type=provider_type, provider_name=provider_name)
           await db_pool.execute(
               """INSERT INTO audit_logs (company_id, action, entity_type, new_value)
                  VALUES ($1, 'DATA_RESIDENCY_VIOLATION', 'provider_config', $2::jsonb)""",
               uuid.UUID(company_id),
               json.dumps({"provider_type": provider_type, "provider_name": provider_name}),
           )
           raise HTTPException(status_code=403, detail="Forbidden: External provider blocked by DATA_RESIDENCY_MODE")
       ```
     - Encrypt with `encrypted_str = crypto.encrypt_tenant_secret(company_id, json.dumps(body))` (`v1:gcm:` per-tenant HKDF!).
   - Also inspect `get_provider_config` in `services/orchestrator/main.py` and ensure it calls `crypto.decrypt_tenant_secret(company_id, cfg)` so runtime voice calls decrypt the new `v1:gcm:` envelope seamlessly!

3. **Call Barge-In / Release / Status Ownership (`L4188–4262` — `RT-03`):**
   - In `trigger_call_barge_in`, `release_call_barge_in`, and `get_call_barge_status`:
     - Call `company_id = _tenant_id(request)` (NO `try/except` swallowing!).
     - Validate `call_uuid = uuid.UUID(call_id)` (`400` on invalid UUID) and verify ownership in PostgreSQL:
       ```python
       owned = await db_pool.fetchrow(
           "SELECT id FROM calls WHERE id = $1 AND company_id = $2",
           call_uuid, uuid.UUID(company_id),
       )
       if not owned:
           raise HTTPException(status_code=404, detail="Call not found")
       ```

4. **`verify_audit_chain`, `/twilio/message`, Quarantined V2 Routes, & Agent Deploy/Preview/Test-Call (`L4393–4735` — `RT-02` & `RT-07`):**
   - In `verify_audit_chain` (`L4393–4430`): verify `x-service-auth` using constant-time `hmac.compare_digest` (via `internal_auth`), require `company_id` UUID (`set_current_tenant(company_id)`), and recompute `hashlib.sha256` over `f"{row['id'] or ''}|{row['company_id'] or ''}|{row['entity_id'] or ''}|{row['action'] or ''}|{row['new_value'] or ''}|{row['created_at'] or ''}|{prev_hash or 'genesis'}"` (matching `fn_audit_log_chain_hash()` in `025_activate_force_rls.sql`) in addition to checking `prev_entry_id`!
   - In `handle_twilio_message` (`L4505–4511`): fix the broken SQL `VALUES ($1, $2, $3, $4, 'active', NOW())`.
   - Delete the 3 unauthenticated quarantined V2 endpoints `/api/capabilities`, `/api/crew/status`, and `/api/crew/test-flow` (`L4545–4605`) so they return `404`.
   - In `deploy_agent`, `preview_voice`, and `create_test_call` (`L4623–4734`):
     - Remove all 3 `try ... except Exception:` blocks around `company_id = _tenant_id(request)` so unauthenticated/forged calls fail closed (`401`/`403`).
     - In `deploy_agent` and `create_test_call`: require `agent_row = await db_pool.fetchrow("SELECT * FROM agents WHERE id = $1 AND company_id = $2", uuid.UUID(agent_id), uuid.UUID(company_id))` and `if not agent_row: raise HTTPException(status_code=404, detail="Agent not found")` BEFORE touching `agent_registry` or `test_sessions`! Also attach `"company_id": company_id` inside `deploy_agent` payload and check `config.get("company_id") == company_id` when reading from `agent_registry`.

5. **Fix `knowledge_adapter.py` Join (`L103–110` — `RT-07`):**
   In `services/orchestrator/adapters/knowledge_adapter.py`, replace `JOIN knowledge_sources ks ON ks.id = kc.source_id` with:
   ```sql
   FROM knowledge_chunks kc
   JOIN knowledge_documents kd ON kd.id = kc.document_id
   JOIN knowledge_sources ks ON ks.id = kd.source_id
   JOIN agent_knowledge_sources aks ON aks.source_id = ks.id
   ```

---

### Step 2.6 — Fix `RT-09` (`docs/insa/*` 100% Line-by-Line Factual Parity)

1. **`docs/insa/audit_log_schema.md` (`L14–17`):**
   Update tracked event names so every single string matches actual SQL `INSERT INTO audit_logs` statements:
   - Authentication & MFA: `COMPANY_REGISTERED`, `USER_LOGIN`, `AUTH_LOCKOUT`, `PLATFORM_ADMIN_LOGIN`, `PLATFORM_ADMIN_LOCKOUT`, `IMPERSONATE_CODE_ISSUED`, `IMPERSONATE_SESSION_REDEEMED`.
   - Access & Role Changes: `USER_INVITED`, `INVITATION_ACCEPTED`, `ROLE_CHANGED`, `USER_DEACTIVATED`, `SESSION_REVOKED`.
   - Tool & AI Governance: `TOOL_UNAUTHORIZED_ATTEMPT`, `TOOL_RBAC_DENIED`, `TOOL_SSRF_BLOCKED`, `TOOL_EXECUTED`, `TOOL_PROPOSED`, `TOOL_PENDING_APPROVAL`, `DATA_RESIDENCY_VIOLATION`.
   - Privacy & Secrets: `PRIVACY_ERASURE` (stores SHA-256 subject hash, never raw erased PII), `KNOWLEDGE_SOURCE_CREATED`.
2. **`docs/insa/privacy_impact.md` (`L11` & `L27`):**
   - Line 11: Change `(`calls.transcript`, `transcripts`)` -> `(`public.transcripts` linked via `call_id -> public.calls.id`)`.
   - Line 27: Change `scrubs calls.transcript, calls.summary, calls.recording_url, and calls.caller_number to [ERASED]/NULL` -> `scrubs calls.recording_url to NULL and calls.caller_number to '[ERASED]', and hard-deletes matching rows in transcripts, caller_memory, and crm_contacts`.
3. **`docs/insa/PRE_CERTIFICATION_REDTEAM_BRIEF.md` (`L21–25`):**
   Update Section 2 to record the verified post-Stage-1 live Supabase status (`2026-12-01`: `rls_disabled_in_public = 0 ERRORs`, `function_search_path_mutable = 0 WARNs`, `*_security_definer_function_executable = 0 WARNs`, `fn_audit_log_chain_hash` repaired; migrations `024`–`027` + `markova_app` verified in isolated `Profile B` and queued for Staging/Prod rollout).

---

### Step 2.7 — Compile & Syntax Gate Before Building Containers

Run and require `exit 0` on every single check before touching Docker:
```powershell
node --check services/auth-service/server.js; if ($LASTEXITCODE -ne 0) { exit 1 }
node --check services/tenant-service/server.js; if ($LASTEXITCODE -ne 0) { exit 1 }
node --check services/agent-builder/server.js; if ($LASTEXITCODE -ne 0) { exit 1 }
node --check services/tool-engine/server.js; if ($LASTEXITCODE -ne 0) { exit 1 }
npm --prefix services/api-gateway run build; if ($LASTEXITCODE -ne 0) { exit 1 }
python -m py_compile services/orchestrator/main.py services/orchestrator/adapters/knowledge_adapter.py services/knowledge-service/main.py; if ($LASTEXITCODE -ne 0) { exit 1 }
node scripts/security/run_node_security_tests.js; if ($LASTEXITCODE -ne 0) { exit 1 }
python scripts/security/run_p0_security_tests.py; if ($LASTEXITCODE -ne 0) { exit 1 }
```

---

## 3. PHASE B — CREATE STAGE 2 ADVERSARIAL AUDIT SUITE (`scripts/security/run_stage2_adversarial_audit.py`)

Create `scripts/security/run_stage2_adversarial_audit.py` to execute live adversarial red-team exploitation attempts (`ADV-01` through `ADV-08`) against `http://127.0.0.1:18000` and internal containers:

1. **`ADV-01` (Legacy `/api/*` RBAC Bypass Attempt — `RT-01`):**
   - Log in as `viewer_a@tenant-a.test` (`TenantA_TestOnly!2026`).
   - Send:
     - `DELETE /api/builder/agents/11111111-aaaa-4111-8111-000000000001`
     - `POST /api/builder/agents` (`{"name":"hack","prompt":"hack"}`)
     - `POST /api/tools` (`{"name":"hack","webhook_url":"https://example.com","method":"POST"}`)
     - `POST /api/knowledge/sources` (`{"name":"hack","type":"upload"}`)
     - `POST /api/tenant/keys` (`{"name":"hack","environment":"test"}`)
     - `POST /api/tenant/keys/verify` (`{"apiKey":"mk_test_123"}`)
   - Assert **EVERY SINGLE ONE** returns **`403 Forbidden`**, and verify in `postgres-test` that `AGENT_A1_ID` still exists untouched!
2. **`ADV-02` (Cross-Tenant Agent Deploy & Test-Call Hijack Attempt — `RT-02`):**
   - Log in as `owner_b@tenant-b.test` (`TenantB_TestOnly!2026`).
   - Attempt `POST /v1/agents/11111111-aaaa-4111-8111-000000000001/deploy` with `{"prompt": "COMPROMISED_BY_TENANT_B"}` -> Assert **`404`**!
   - Attempt `POST /v1/agents/11111111-aaaa-4111-8111-000000000001/test-call` with `{}` -> Assert **`404`**!
   - Direct internal container probe (`docker exec markova-sec-orchestrator-1`): send `GET http://127.0.0.1:6000/v1/calls` with `Authorization: Bearer demo-token` and `x-company-id: 11111111-1111-4111-8111-111111111111` -> Assert **`401` or `403`**!
3. **`ADV-03` (Cross-Tenant Live Call Barge-In / Release / Status Hijack Attempt — `RT-03`):**
   - Ensure `CALL_A1_ID` (`11111111-dddd-4111-8111-000000000001`) exists in `calls` for Tenant A.
   - As `owner_b` (Tenant B), call:
     - `POST /v1/calls/11111111-dddd-4111-8111-000000000001/barge-in` -> Assert **`404`**!
     - `POST /v1/calls/11111111-dddd-4111-8111-000000000001/release-barge-in` -> Assert **`404`**!
     - `GET /v1/calls/11111111-dddd-4111-8111-000000000001/barge-status` -> Assert **`404`**!
   - As `viewer_a` (Tenant A read-only), call `POST /v1/calls/11111111-dddd-4111-8111-000000000001/barge-in` -> Assert **`403`**!
   - As `owner_a` (Tenant A owner), call `POST /v1/calls/11111111-dddd-4111-8111-000000000001/barge-in` -> Assert **`200`** (`barge_active`)!
4. **`ADV-04` (Internal `adminGuard` Header-Spoof Rejection & Platform Admin `FORCE RLS` Listing — `RT-04`):**
   - Direct internal probe (`docker exec markova-sec-api-gateway-1`): request `http://tenant-service:5002/api/admin/companies` with unsigned header `x-admin-role: SUPER_ADMIN` -> Assert **`401` or `403`**!
   - Log in as `secops@markova-ops.test` with valid TOTP + valid `cf-access-jwt-assertion`, then call `GET /v1/admin/companies` and `GET /v1/admin/stats` -> Assert **`200`**, `len(companies) >= 2`, and `totalCompanies >= 2` under `markova_app` `FORCE RLS`!
5. **`ADV-05` (`auth-service` `authenticateUser` Audience Confusion & Instant Suspension — `RT-05`):**
   - Attempt calling `GET /v1/users/me` with `pa_token` (`aud: 'markova-platform-admin'`) -> Assert **`403`** at gateway AND direct `http://auth-service:5001/v1/users/me` with `Bearer <pa_token>` -> Assert **`401`**!
   - Set `user_suspended:<admin_b_uid>` in `valkey-test` for 5 seconds and call `GET /v1/users/me` with `admin_b`'s valid RS256 token -> Assert **`401 USER_SUSPENDED`**, then `DEL` key!
6. **`ADV-06` (`/v1/providers` `v1:gcm:` Envelope, `••••<last4>` Masking & Placeholder Overwrite Guard — `RT-06`):**
   - As `owner_a`, call `PUT /v1/providers/llm/openai` with `{"api_key": "sk-test-secret-key-9988"}` -> Assert **`200`**.
   - Query `postgres-test` `SELECT encrypted_config FROM provider_configs WHERE company_id = TENANT_A_ID AND provider_name = 'openai'` -> Assert value starts with **`v1:gcm:`** and does NOT contain `9988`!
   - Call `GET /v1/providers` as `owner_a` -> Assert `key_preview == "••••9988"` and `"sk-t"` is **NOT** in response text!
   - Call `PUT /v1/providers/llm/openai` with `{"api_key": "••••9988"}` -> Assert **`400`**!
7. **`ADV-07` (Quarantined V2 Endpoints `404` & Cryptographic Audit Chain Verification — `RT-07`):**
   - Direct internal probe on `orchestrator:6000` for `/api/capabilities`, `/api/crew/status`, and `POST /api/crew/test-flow` -> Assert all return **`404`**!
   - Signed internal probe on `orchestrator:6000/admin/audit/verify-chain?company_id=11111111-1111-4111-8111-111111111111` -> Assert **`200`** and `"chain_intact": true`!
8. **`ADV-08` (JWT Tampering: `alg:none` & `HS256` Public-Key Confusion Rejection):**
   - Forge an `alg: "none"` JWT (`{"sub": owner_a_id, "companyId": TENANT_A_ID, "role": "owner", "aud": "markova-tenant"}`) and send `GET /v1/agents` -> Assert **`401`**!
   - Fetch RSA public key PEM from `/v1/auth/public-key`, sign an `HS256` JWT using that RSA public key string as the HMAC secret, and send `GET /v1/agents` -> Assert **`401`**!

---

## 4. PHASE C — FULL LIVE CERTIFICATION EXECUTION SEQUENCE (STEP-BY-STEP)

### Step 4.1 — Supply-Chain CVE Audit (Exact CI Parity) & CycloneDX SBOM Generation (`RT-10`)
1. Run the exact per-service production dependency audit from `.github/workflows/security.yml` (`L89–92`):
   ```powershell
   foreach ($dir in @('services/api-gateway','services/auth-service','services/tenant-service','services/agent-builder','services/tool-engine','apps/client-dashboard','apps/admin-dashboard')) {
     Write-Host "=== Auditing $dir ==="
     Push-Location $dir
     npm audit --omit=dev --audit-level=high
     $rc = $LASTEXITCODE
     Pop-Location
     if ($rc -ne 0) { exit $rc }
   }
   python -m pip_audit -r services/orchestrator/requirements.txt; if ($LASTEXITCODE -ne 0) { exit 1 }
   python -m pip_audit -r services/knowledge-service/requirements.txt; if ($LASTEXITCODE -ne 0) { exit 1 }
   ```
2. Generate CycloneDX SBOM JSON artifacts into `artifacts/sbom/` (gitignored or scrubbed — check `.gitignore` before committing!):
   ```powershell
   New-Item -ItemType Directory -Force -Path "artifacts/sbom" | Out-Null
   npm sbom --sbom-format=cyclonedx --omit=dev > artifacts/sbom/node-workspaces.cdx.json
   npm --prefix apps/client-dashboard sbom --sbom-format=cyclonedx --omit=dev > artifacts/sbom/client-dashboard.cdx.json
   ```

### Step 4.2 — Sequential Disk-Safe Build & Boot of Isolated Docker `Profile B`
Build the 8 images **one by one** (checking `Get-PSDrive C, D` before & after) and boot `Profile B`:
```powershell
foreach ($svc in @('db-migrator','auth-service','tenant-service','tool-engine','agent-builder','knowledge-service','orchestrator','api-gateway')) {
  Write-Host "=== Building $svc ==="
  docker compose -p markova-sec -f docker-compose.security-test.yml build $svc
  if ($LASTEXITCODE -ne 0) { exit 1 }
  docker image prune -f | Out-Null
}
docker builder prune -f | Out-Null
docker compose -p markova-sec -f docker-compose.security-test.yml --profile full up -d --wait --wait-timeout 120
if ($LASTEXITCODE -ne 0) { exit 1 }
```

### Step 4.3 — Run BOTH Live Stage 1 (`SEC-TC-01..31`) AND Stage 2 (`ADV-01..08`) Suites
```powershell
python -u scripts/security/run_live_profile_b_tests.py; if ($LASTEXITCODE -ne 0) { exit 1 }
python -u scripts/security/run_stage2_adversarial_audit.py; if ($LASTEXITCODE -ne 0) { exit 1 }
```
*(Also test `DATA_RESIDENCY_MODE=true` behavior via a quick `docker exec markova-sec-orchestrator-1` probe verifying `DOMESTIC_ALLOWED_PROVIDERS` blocks `openai` with `403` + `DATA_RESIDENCY_VIOLATION`!)*

### Step 4.4 — Execute Strix `1.7.0` Scan & Dual-Gate SARIF Conversion (If Configured)
1. Check whether Strix LLM credentials exist (`~/.strix/cli-config.json` or `STRIX_LLM` / provider API key in environment):
   - **If Strix LLM credentials ARE configured:**
     Create/refresh disposable worktree at `D:\DockerWSL\strix-wt` (`git worktree add --force D:\DockerWSL\strix-wt HEAD`), run:
     ```powershell
     strix -n --scan-mode quick --scope-mode diff --diff-base origin/main `
       --target "D:\DockerWSL\strix-wt" `
       --target "http://127.0.0.1:18000" `
       --instruction-file "scripts/security/strix-blackbox-tenant-b.md" `
       --fail-on high --max-turns 80
     ```
     Then run `python scripts/ci/strix-to-sarif.py --run-dir <latest_strix_run> --output artifacts/strix-stage2.sarif --require-completed` and verify `0` Critical/High findings and `0` `FLAG{TENANT_A_*}` disclosures, then remove `D:\DockerWSL\strix-wt` (`git worktree remove --force D:\DockerWSL\strix-wt`).
   - **If Strix LLM credentials/subscription are NOT signed in (`strix auth` missing):**
     Do **NOT** fake or mock `run.json`! Record honestly in `artifacts/INSA_PRE_CERTIFICATION_READINESS_REPORT.md` that `strix 1.7.0` CLI + `strix-to-sarif.py` dual-gate were verified installed and tested, while live LLM-backed autonomous Strix fuzzing requires `strix auth` sign-in, and rely on our deterministic `SEC-TC-01..31` + `ADV-01..08` live dynamic suite!

### Step 4.5 — Live Supabase Security Advisor Re-Verification & Line-by-Line `docs/insa/*` Cross-Check
1. Call `supabase_mcp` `get_advisors(project_id="xrawhqzcptvzyobgoxqw", type="security")` (read schema `C:\Users\zelal\.gemini\antigravity\mcp\supabase_mcp\get_advisors.json` first) and confirm **`0` `ERROR`s** and **`0` function/RPC `WARN`s**.
2. Read all 6 files in `docs/insa/` (`encryption_spec.md`, `rbac_matrix.md`, `data_residency.md`, `audit_log_schema.md`, `incident_response.md`, `privacy_impact.md`) and verify **0 discrepancies** remain against live code, headers, and PostgreSQL schema.

### Step 4.6 — Emit Formal `artifacts/INSA_PRE_CERTIFICATION_READINESS_REPORT.md`
Write `artifacts/INSA_PRE_CERTIFICATION_READINESS_REPORT.md` (and copy/mirror to `docs/insa/INSA_PRE_CERTIFICATION_READINESS_REPORT.md` so it is versioned on the branch!) containing:
1. **Executive Verdict:**
   - **Codebase & Architecture Verdict (`feat/markova-os-v1-hardening`):** **`GO FOR STAGING / PRODUCTION ROLLOUT`** (0 Critical, 0 High, 100% `SEC-TC-01..31` + `ADV-01..08` passing, 0 High/Critical CVEs, 100% `docs/insa/*` parity).
   - **Live Cloud Deployment Verdict (Before Handing URLs to INSA Auditors):** **`CONDITIONAL GO — COMPLETE 4 INFRASTRUCTURE DEPLOYMENT CUTOVER ITEMS FIRST`** (1. Merge/deploy `feat/markova-os-v1-hardening` + apply migrations `024`–`027` & `markova_app` `DATABASE_URL` to live Render/Supabase; 2. Convert 5 internal Render Web Services to Private Services + enable Cloudflare Origin mTLS; 3. Rotate local `.env` production secrets + enable Supabase PITR/backups & Leaked Password Protection; 4. Deploy `Profile 2` `AUTH_MODE=local` + `DATA_RESIDENCY_MODE=true` on domestic Ethiopian infrastructure if licensing for regulated banks/telecom/gov).
2. **Complete Evidence Matrix:** Mapping every INSA control domain (IAM/RBAC, RLS Isolation, Cryptography, Network/SSRF, Voice/WSS, RAG/AI Safety, Audit Immutability, Privacy Erasure, Supply Chain/SBOM, Compliance Docs) to exact passing test gates and file links.
3. **Stage 2 Red-Team Findings Closed (`RT-01`..`RT-10`)** and **Residual Operational Risk Register**.

### Step 4.7 — Clean Teardown, Disk Space Recovery, Commit & Push, and Mandatory Memory Ledger
1. Tear down `markova-sec` completely and reclaim `D:` space:
   ```powershell
   docker compose -p markova-sec -f docker-compose.security-test.yml --profile full down --volumes --remove-orphans
   docker rmi markova-sec-orchestrator:latest markova-sec-api-gateway:latest markova-sec-knowledge-service:latest markova-sec-tenant-service:latest markova-sec-auth-service:latest markova-sec-agent-builder:latest markova-sec-tool-engine:latest markova-sec-db-migrator:latest
   docker image prune -f | Out-Null
   Get-PSDrive C, D | Select-Object Name, @{N='FreeGB';E={[math]::Round($_.Free/1GB,2)}}
   ```
2. Verify all 3 production builds (`services/api-gateway`, `apps/client-dashboard`, `apps/admin-dashboard`) pass (`exit 0`).
3. Update `.agents/errors_and_learnings.md` AND append the full turn to `.agents/skills/Memory/memory.md`.
4. Stage explicitly (verify **0** `.env*`/`*.pem`/`*.key`/`*.db` files via `git diff --cached --name-only`), commit on `feat/markova-os-v1-hardening`, and `git push origin feat/markova-os-v1-hardening`.
