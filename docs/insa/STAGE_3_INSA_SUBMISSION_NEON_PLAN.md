# STAGE 3 — INSA SUBMISSION READINESS: MASTER ARCHITECT BLUEPRINT FOR NEON

**Author:** Claude Sonnet 5.5 (architect / analyst). **Executor:** Gemini 4 Neon (hands only).
**Branch:** `feat/markova-os-v1-hardening` (base commit `0ed566e`). **Never touch `main` or `ai call center/`.**
**Goal:** close every remaining finding an INSA reviewer or pentester will hit, stand up an INSA-ready *audit environment*, assemble the submission dossier, and end with a go / no-go that is backed by evidence, not claims.

> Read this entire file before running anything. Do not improvise. If a step's expected output does not match, STOP and report; do not "fix forward" without writing the deviation in `.agents/errors_and_learnings.md`.

---

## 0. HARD RULES

1. **Disk survival (C: ~3.4 GB, D: ~15 GB free).** Docker builds are sequential. After every build or scan: `docker builder prune -f` and remove images you no longer need. New scanner images (ZAP, testssl) are removed immediately after use. Check `Get-PSDrive C,D` before and after every Docker phase; stop if C: < 1.5 GB.
2. **Secrets never enter the transcript.** Passwords, API keys, DB URLs, TOTP seeds, `RENDER_API_KEY`, Supabase keys: read from environment variables only, never `echo`, never pass as MCP arguments, never write to a tracked file. Use `$env:NAME` in PowerShell and `os.environ[...]` in Python. If a step needs a secret that is not in the environment, STOP and ask the user to set it in their own shell.
3. **Approval gates (marked 🛑).** Anything that costs money, mutates a live cloud resource, or touches production data needs an explicit "yes" from the user in chat first. Read-only MCP calls need no approval.
4. **Honesty rule.** Never write a compliance claim (docs, report, README) that you have not verified in code or against a live system in this run. Unverified items go in the "Not yet verified" table, not in the pass list.
5. **No new dependencies** in `package.json` / `requirements.txt` unless a step explicitly says so.
6. **Logging duties (workspace AGENTS.md):** prepend an entry to `.agents/errors_and_learnings.md` for every bug you hit and fix; append `### Turn N` to `.agents/skills/Memory/memory.md` before finishing; never stage `.env*`, `*.pem`, `*.key`, `services/voice-runtime/`, `skills-lock.json`.
7. **Tooling reality:**
   - Vercel MCP (`vercel-plugin_vercel`) and Supabase MCP (`supabase_mcp`) are connected and were used for the analysis in §1.
   - **There is no Render MCP** (marketplace search returned nothing). Render work is done through `render.yaml` (infra-as-code), the Render dashboard (user), or the Render REST API with `RENDER_API_KEY` from the user's environment (read-only scripts first).
   - **There is no Cloudflare tool.** Cloudflare steps are a user checklist (§9.4).

---

## 1. GROUND TRUTH (live evidence gathered with MCP on 2026-12-02/03)

| Surface | Finding | Evidence |
| :--- | :--- | :--- |
| **Supabase `markova-os`** (`xrawhqzcptvzyobgoxqw`, `us-east-2`, Postgres 17) | **Hardening is NOT on the live DB.** `schema_migrations` stops at `023_performance_indexes`. Migrations `024`–`027` are not applied. | `SELECT * FROM schema_migrations` |
| | Role `markova_app` does not exist; `forced_rls_tables = 0`; none of the `auth_*` / `platform_admin_*` / `gateway_*` / `telephony_*` RPCs exist. Live services still run as `postgres` (`rolbypassrls = true`). | `pg_roles`, `pg_class`, `pg_proc` queries |
| | Security advisor: `0` ERROR. WARN: `extension_in_public` (`vector`), `auth_leaked_password_protection`. INFO: `rls_enabled_no_policy` on 30 tables. | `get_advisors(security)` |
| | 62 public tables (list captured). All must end with `ENABLE` + `FORCE` RLS. | `information_schema.tables` |
| **Vercel `markova-os-client-dashboard`** (`prj_7G7vBTEjo81snC0j4azQuEx6rEhL`) | Production (`app.markova.tech`) still serves `main` commit `b92ccfe` (READY). | `list_deployments` |
| | **All 3 hardening-branch deployments after `9d9e41b` are `ERROR`**, including `0ed566e`. Root cause (build log): `Cannot find module @rollup/rollup-linux-x64-gnu`. Commit `3dff722` rewrote `package-lock.json` (-10k lines); the lockfile now records only `win32` optional binaries for `@rollup/*` and `@esbuild/*`. `9d9e41b` lockfile has all platforms. | `list_deployment_events`, `Select-String package-lock.json`, `git show 9d9e41b:package-lock.json` |
| | `apps/client-dashboard/vercel.json` has SPA rewrite only: **no security headers**. Env: `VITE_API_URL` (encrypted), `VITE_SUPABASE_URL`/`ANON_KEY` (sensitive). No Vercel firewall config. | `get_project`, `filter_project_envs`, `get_firewall_config` |
| **Vercel (team)** | **No project exists for `apps/admin-dashboard`.** Only `nuracare`, `markova-os-client-dashboard`, `flexpay`, `markova-website`. `admin.markova.tech` is not served from Vercel. | `list_projects` |
| **Render** | Not inspectable (no MCP). `render.yaml` on the branch declares gateway + orchestrator as `web`, five internal services as `pserv`; the live account may still have them as public `web`. **Unverified.** | `render.yaml` |
| **Cloudflare** | Not inspectable. Code requires `cf-access-jwt-assertion` for all admin paths. Whether `markova.tech` DNS is on Cloudflare is **unverified**. | `auth.middleware.ts` |

---

## 2. DECISIONS (defaults apply if the user does not answer; Neon must restate them to the user before §9)

| ID | Decision | Default |
| :--- | :--- | :--- |
| **D1** | INSA test target | A **separate "audit environment"** (own Supabase project, own Render services, own Vercel project, synthetic data) built from this branch. INSA never touches real customer data. Production cutover (§11) happens afterwards. |
| **D2** | Licence scope | **Profile 1 — commercial cloud SaaS** for the first submission. Profile 2 (sovereign on-prem, banks/telecom/gov) is a separate later stage. The dossier states the Ohio hosting region honestly. |
| **D3** | If `markova.tech` DNS is not on Cloudflare | Use fallback task **A13** (admin IP allowlist) and tell the user Cloudflare mTLS is not available; do not claim it. |
| **D4** | Region | Audit env mirrors prod (`us-east-2`) for parity. Moving to Supabase `af-south-1` is a Stage 4 option and must be documented, not silently done. |

---

## 3. FINDINGS REGISTER (everything Stage 3 closes)

| ID | Sev | Finding | Where | Task |
| :--- | :---: | :--- | :--- | :---: |
| **INSA-GAP-01** | **HIGH** | Legacy POC WebSocket `/ws/media-stream` is mounted with no auth and no quota; the gateway `/ws` proxy is installed with `app.use` **before** Nest `AuthMiddleware`, so every `/ws/*` path reaches the orchestrator unauthenticated and un-canonicalised. No WebSocket `Origin` check (cross-site WebSocket hijacking). | `orchestrator/main.py:537-538`, `media_stream.py`, `api-gateway/src/main.ts:98-105` | A1 |
| **INSA-GAP-02** | **HIGH** | `campaigns.py` trusts raw `X-Company-ID` (no signature check) on a public service, accepts foreign `agent_id`/`phone_number_id`, queries a non-existent `provider_configs.config` column, dialer reads `campaigns` with no tenant context (0 rows under FORCE RLS). | `orchestrator/campaigns.py` | A2 |
| **INSA-GAP-03** | MED | Public orchestrator exposes `/docs`, `/redoc`, `/openapi.json`; `/metrics` is fail-open when `PROMETHEUS_SCRAPE_SECRET` is unset; `/health/detailed` leaks dependency state; no security headers; duplicate `/health` route; root JSON advertises `/docs`. Gateway `/docs` loads third-party `unpkg.com` script and its inline script is blocked by the gateway's own CSP; `/pricing` inline page is also CSP-broken. | `orchestrator/main.py:481-618, 2093-2125`, `app.controller.ts:327-434` | A3 |
| **INSA-GAP-04** | MED | Both dashboards ship with no HSTS/CSP/X-Frame-Options/nosniff/Referrer-Policy/Permissions-Policy. Admin dashboard has no SPA rewrite and no host. | `apps/*/vercel.json` | A4 |
| **INSA-GAP-05** | MED | Brute-force lockout and the gateway per-tenant limiter are **fail-open when Valkey is down**. | `auth-service` login, `rate-limiter.service.ts` | A5 |
| **INSA-GAP-06** | MED | `POST /api/contact` is anonymous, picks `SELECT id FROM companies LIMIT 1` under a service-account context and writes a lead into an **arbitrary tenant's CRM** (or 400s under FORCE RLS). No rate limit, no validation. | `tenant-service/server.js:781-814` | A6 |
| **INSA-GAP-07** | **HIGH** | **API keys are unscoped.** `/api/tenant/keys/verify` returns no permissions; the gateway defaults to `['*']` and **skips RBAC entirely for `role: 'api'`**. A leaked `mk_live_` key can create keys, rewrite provider secrets, change billing, run privacy erasure. | `auth.middleware.ts:364-373,573`, `tenant-service/server.js:119-146` | A7 |
| **INSA-GAP-08** | **HIGH (functional + security)** | After the hardened gateway ships, the client dashboard **cannot log in**: it uses the raw Supabase access token as its API token, and the gateway rejects non-`RS256` tokens (`TOKEN_EXCHANGE_REQUIRED`). `exchange-supabase` is never called. Refresh token (7 d) sits in `localStorage`. Hard-coded demo credentials (`MarkovaDemo2026!`) ship in the production bundle. | `client-dashboard/src/api/client.js`, `Login.jsx` | A8 |
| **INSA-GAP-09** | MED | Billing webhook HMAC is computed over `JSON.stringify(req.body)` (re-serialised, not the raw bytes), no timestamp tolerance, no replay protection. | `tenant-service/server.js:222-275` | A9 |
| **INSA-GAP-10** | LOW | `/audio/tts_<sha256[:16]>.wav` names are deterministic from `(company, provider, voice, text, emotion)`; files are public and never expire. | `orchestrator/main.py:1764-1791,566` | A10 |
| **INSA-GAP-11** | MED | Client-IP handling: gateway uses `trust proxy 1`, which is wrong once Cloudflare is in front (every user appears as a Cloudflare edge IP); `auth-service` has no `trust proxy`, so behind the gateway every login shares the gateway IP and an attacker can **lock out any victim account** with 5 bad attempts. | `main.ts:50`, `auth-service` login | A5 |
| **INSA-GAP-12** | MED | Supabase password policy is the Supabase default for browser sign-ups (Markova's 12-char policy is bypassed in hybrid mode). | Supabase Auth settings | O3 |
| **INSA-GAP-13** | **BLOCKER (ops)** | Live DB/services/frontends do not run the hardened code (§1). Vercel builds fail. | §1 | B1, §9, §11 |

Out of scope / accepted and documented: `RES-04` (moderate transitive advisories needing Express 5 / Nest 12), `extension_in_public` (`vector`, documented unless P2 task A14 is approved).

---

## 4. EXECUTION ORDER

```
Phase A  Code fixes (local, no cloud)              A1..A14
Phase B  Build fixes + new test gates              B1..B4   -> 35/35 live gates
Phase C  Infra-as-code (render.yaml, vercel.json)  C1..C3
Phase D  INSA dossier (docs)                       D1..D8
Phase E  Audit environment (cloud)  🛑             E1..E7
Phase F  External verification                     F1..F5
Phase G  Report, logs, commit, push                G1..G3
Phase H  Production cutover runbook (user-gated)   H1..H3
```

Do **not** start Phase E until Phase B reports `35/35`. Do **not** start Phase H without the user's written go-ahead.

---

## 5. PHASE A — CODE FIXES

Before editing, read: `services/orchestrator/internal_auth.py` (full), `services/orchestrator/main.py` lines 1–60 and the `_tenant_id` function, `services/api-gateway/src/app.module.ts`, `services/auth-service/server.js` lines 540–582 (register/login head), and `kernel/security/cors-options.js`.

### A1 — WebSockets (INSA-GAP-01)

**A1.1 Orchestrator.**
1. `Select-String -Path services/orchestrator/*.py -Pattern "media_stream import|media_stream_router|from media_stream"` — confirm only `main.py` lines 537–538 use the legacy router.
2. Delete those two lines. `git mv services/orchestrator/media_stream.py _quarantine/v2-backlog/orchestrator/media_stream.py` (create dirs). Keep `media_stream_handler.py` (used by the authenticated `/ws/media-stream/{call_sid}`).
3. Open `create_test_call` (`@app.post("/v1/agents/{agent_id}/test-call")`, ~line 4798). Ensure `session_id = secrets.token_urlsafe(32)` (replace `uuid4()` if used) and store `created_at`; in `agent_test_ws` reject sessions older than 120 s that were never connected (`close(code=4004)`), and reject if `Origin` header is present and not in `allowed_orch_origins`.
4. In `websocket_endpoint` (`/ws/flow-monitor/{company_id}`) add the same `Origin` check before `accept()`: `origin = websocket.headers.get("origin"); if origin and origin not in allowed_orch_origins: await websocket.close(code=4403); return`.

**A1.2 Gateway** `services/api-gateway/src/main.ts`. Replace the `app.use('/ws', createProxyMiddleware(...))` block with an explicit upgrade handler (HTTP-level `app.use` is never called for `Upgrade` requests anyway, which is why the current guard is meaningless):

```ts
const WS_ALLOWED: RegExp[] = [
  /^\/ws\/flow-monitor\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^\/ws\/agent-test\/[A-Za-z0-9_-]{16,128}$/,
];
const wsProxy = createProxyMiddleware({
  target: process.env.ORCHESTRATOR_URL || 'http://orchestrator:6000',
  changeOrigin: true,
  ws: true,
});
const httpServer = app.getHttpServer();
httpServer.on('upgrade', (req: any, socket: any, head: any) => {
  const rawPath = String(req.url || '').split('?')[0];
  const canonical = rawPath.replace(/\/{2,}/g, '/');
  const origin = req.headers.origin as string | undefined;
  const originOk = !origin || envOrigins.includes(origin) ||
    (process.env.NODE_ENV !== 'production' && /localhost|127\.0\.0\.1/.test(origin));
  if (!originOk || rawPath !== canonical || !WS_ALLOWED.some((r) => r.test(canonical))) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  // strip any client-supplied internal headers before forwarding
  for (const h of ['x-service-auth','x-gateway-sig','x-gateway-timestamp','x-tenant-id','x-company-id','x-user-id','x-role']) delete req.headers[h];
  (wsProxy as any).upgrade(req, socket, head);
});
```
Remove the old `app.use('/ws', ...)` entirely (non-upgrade requests to `/ws/*` then fall through to Nest and 404 via `AuthMiddleware` default-deny; verify). Place this after `app.listen` has created the server only if `getHttpServer()` is not ready earlier; otherwise move the handler to just after `await app.listen(port)`.

**Verify (A1):** `node --check`-equivalent `npx nest build` exit 0; `py_compile` exit 0.

### A2 — Campaigns (INSA-GAP-02)

1. **Shared verified-tenant helper.** Read `main.py::_tenant_id` and `internal_auth.verify_internal_request`. Move the verified-tenant logic into `internal_auth.py` as `def require_verified_tenant(request) -> str` (fail-closed: requires valid `x-gateway-sig` + timestamp window or `x-service-auth`, then returns the validated UUID string). `main.py::_tenant_id` becomes a thin wrapper. `campaigns.get_tenant_id` calls `require_verified_tenant`. (Moving it avoids a circular import because `main.py` imports `campaigns`.)
2. **Ownership checks** inside `create_campaign`: `SELECT 1 FROM agents WHERE id=$1 AND company_id=$2` and `SELECT 1 FROM phone_numbers WHERE id=$1 AND company_id=$2`; `404` on miss.
3. **Contacts:** cap `len(contacts) <= 1000`, validate each `phone_number` against `^\+[1-9]\d{6,14}$`, reject otherwise (`422`). Skip silently-duplicate numbers per campaign.
4. **Carrier credentials:** replace the `provider_configs.config` query with the real column `encrypted_config` (JSONB holding a `v1:gcm:` JSON string, see `PUT /v1/providers` code at ~line 4114 and `crypto.decrypt_tenant_secret`). Mirror exactly how the providers endpoint reads it; no new crypto code.
5. **Dialer discovery under FORCE RLS** — add to new migration `028_stage3_hardening.sql` (see §5.14):
```sql
CREATE OR REPLACE FUNCTION public.dialer_list_running_campaigns()
RETURNS TABLE (id UUID, company_id UUID, phone_number_id UUID)
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.id, c.company_id, c.phone_number_id FROM public.campaigns c WHERE c.status = 'running';
$$;
REVOKE ALL ON FUNCTION public.dialer_list_running_campaigns() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.dialer_list_running_campaigns() TO markova_app;
```
   `process_campaigns` replaces `pool.fetch("SELECT ... FROM campaigns WHERE status='running'")` with `pool.fetch("SELECT * FROM public.dialer_list_running_campaigns()")`.
6. Remove the broad `except Exception: sleep(10)` around discovery; log the error with `logger.error("campaign_discovery_failed", ...)`.

### A3 — Orchestrator & gateway exposure (INSA-GAP-03)

**Orchestrator (`main.py`):**
1. `IS_PROD = os.getenv("ENVIRONMENT", os.getenv("NODE_ENV","development")).lower() == "production"`; `app = FastAPI(title=..., version=..., lifespan=lifespan, docs_url=None if IS_PROD else "/docs", redoc_url=None if IS_PROD else "/redoc", openapi_url=None if IS_PROD else "/openapi.json")`.
2. `/` root: drop the `"docs"` key. Delete the **second** `@app.get("/health")` (line ~2093, shadowed). Keep the first.
3. `/health/detailed`: require `verify_internal_request`; else `404`.
4. `/metrics`: if `PROMETHEUS_SCRAPE_SECRET` is unset **and** `IS_PROD` → `404`; compare with `hmac.compare_digest`.
5. Add security-header middleware (HTTP middleware, applied to every response):
```python
@app.middleware("http")
async def _security_headers(request: Request, call_next):
    resp = await call_next(request)
    resp.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains; preload"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Referrer-Policy"] = "no-referrer"
    resp.headers["Permissions-Policy"] = "geolocation=(), camera=(), microphone=(), payment=()"
    resp.headers["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'none'"
    if not request.url.path.startswith("/audio/"):
        resp.headers["Cache-Control"] = "no-store"
    return resp
```
6. **Edge guard (defense in depth):** HTTP middleware, production only. Public allowlist prefixes: `/incoming-call`, `/handle-input`, `/stream-response`, `/sip-response`, `/twilio/`, `/health`, `/audio/`, `/ws/`. For any other path, require a valid internal signature (`verify_internal_request`) or return `401` before routing. Must run **before** `_bind_verified_tenant_rls_context`. WebSocket scopes are not passed through `@app.middleware("http")`, so also keep the per-handler checks.

**Gateway (`app.controller.ts`):**
1. `getDocs`, `getOpenApi`, `getPricingPage`: gate with `process.env.ENABLE_PUBLIC_DOCS === 'true'` (default off) → otherwise `404`. Remove `unpkg.com` usage entirely (if kept, vendor `swagger-ui-dist` is a new dependency → not allowed; docs live in `apps/client-dashboard/public/openapi.yaml` and the website).
2. Keep JSON `/v1/pricing`. In `AuthMiddleware.publicPaths` leave the entries; the handlers now 404.

### A4 — Frontend security headers (INSA-GAP-04)

Create/replace `apps/client-dashboard/vercel.json` and create `apps/admin-dashboard/vercel.json`.

1. Inspect `index.html` of both apps and `dist/` for inline `<script>`, third-party fonts/CDNs, and `data:`/`blob:` usage; the CSP must be derived from reality.
2. Determine the real API/Supabase origins: API host from the built bundle of the current production site (`curl.exe -s https://app.markova.tech/ | Select-String assets`, then search the JS for `https://`), Supabase host from `.env.example`.
3. Template (fill the `<...>`; **start with `Content-Security-Policy-Report-Only` for the Playwright run, switch to enforcing `Content-Security-Policy` once zero violations**):
```json
{
  "rewrites": [{ "source": "/((?!assets/|.*\\..*).*)", "destination": "/index.html" }],
  "headers": [
    { "source": "/(.*)", "headers": [
      { "key": "Strict-Transport-Security", "value": "max-age=63072000; includeSubDomains; preload" },
      { "key": "X-Content-Type-Options", "value": "nosniff" },
      { "key": "X-Frame-Options", "value": "DENY" },
      { "key": "Referrer-Policy", "value": "strict-origin-when-cross-origin" },
      { "key": "Permissions-Policy", "value": "geolocation=(), camera=(), payment=(), microphone=(self)" },
      { "key": "Cross-Origin-Opener-Policy", "value": "same-origin" },
      { "key": "Content-Security-Policy", "value": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' <API_ORIGIN> wss://<API_HOST> <SUPABASE_ORIGIN>; media-src 'self' blob: <API_ORIGIN>; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests" }
    ]},
    { "source": "/assets/(.*)", "headers": [{ "key": "Cache-Control", "value": "public, max-age=31536000, immutable" }] }
  ]
}
```
   Admin variant: drop `microphone`, drop the Supabase origin, add `{ "key": "X-Robots-Tag", "value": "noindex, nofollow" }`, and `connect-src` only the API origin. `'unsafe-inline'` is allowed for **style only** (React inline styles); `script-src` stays `'self'`.
4. The existing rewrite regex only excluded `assets/`; the new one also excludes file-like paths so `openapi.yaml`, `favicon.svg` keep working — verify by `vite preview` + `curl`.

### A5 — Fail-closed throttling & client-IP correctness (INSA-GAP-05, GAP-11)

1. **Trusted proxy hops.** Gateway `main.ts`: `expressApp.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS || 1))`. `auth-service/server.js`: add `app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS || 1))` before routes. Default 1 (gateway → service). Production with Cloudflare in front of the gateway sets `TRUST_PROXY_HOPS=2` **on the gateway only** (auth-service stays 1 because it only sees the gateway). Document both in `render.yaml` and `docs/insa/network_architecture.md`.
2. **Lockout keying.** Keep `(email, ip)` hard lock at 5/15 min **and** add a per-email soft limiter: 20 failures/15 min per email triggers a progressive delay (`await sleep(min(2^n,8)s)`) instead of a hard lock, so an attacker on one IP cannot lock a victim out from another IP. Apply to `/login`, `/clients/login`, `/admin/login`, `/workspace-login`.
3. **Fail-closed when Valkey is down.** In each of those handlers: `if (!redisClient.isReady) { use inMemoryLimiter }` where `inMemoryLimiter` is a small `Map` with TTL (same 5/15 thresholds, per process). Do not return 200-path without a limiter.
4. **Gateway auth-route limiter** (no new dependency; `express-rate-limit` already imported). In `main.ts`, before the global limiter:
```ts
const authLimiter = rateLimit({ windowMs: 60_000, max: 20, standardHeaders: true, legacyHeaders: false, validate: { xForwardedForHeader: false } });
app.use(/^\/(v1|api)\/(auth\/(login|register|refresh|refresh-token|exchange-supabase|workspace-login|admin\/login)|clients\/(login|register))\/?$/i, authLimiter);
```
5. `rate-limiter.service.ts`: on Valkey error, fall back to a per-process token map (same per-plan limits) instead of `return false`.

### A6 — Contact form (INSA-GAP-06) `tenant-service/server.js`

Rewrite `POST /api/contact`:
1. Require env `CONTACT_LEAD_COMPANY_ID` (UUID of a platform-owned "Markova Internal" company). If unset → `503` (never pick a random tenant).
2. Validate: `email` regex + ≤254 chars; `firstName/lastName/company/service` ≤100; `message` ≤2000; `phone` `^[+0-9 ()-]{6,20}$`; reject unknown shapes with `400`.
3. Honeypot field `website`: if non-empty return `200 {success:true}` and store nothing.
4. Insert under `runWithTenantContext(CONTACT_LEAD_COMPANY_ID, ...)` with `tenantDb.query` and the fixed company id; never read `x-company-id`.
5. The gateway limiter in A5 (5/hour/IP for `/api/contact`) is added as a second limiter: `app.use(/^\/api\/contact\/?$/i, rateLimit({ windowMs: 3_600_000, max: 5, ... }))`.
6. Add `scripts/security/seed-internal-company.py` (idempotent) that creates the internal company and prints only its UUID.

### A7 — Scoped API keys (INSA-GAP-07)

1. **Scope vocabulary (API keys only).** Allowed: `agents:read|create|update`, `knowledge:read|create|update`, `calls:read|barge`, `analytics:read`, `crm:read|write`, `phone:read`, `integrations:read`. **Forbidden for API keys, always:** `keys:*`, `settings:*`, `billing:*`, `users:*`, `governance:*`, `privacy`, `agents:delete`, `knowledge:delete`, `phone:create|delete`, providers.
2. **Migration 028** (same file): `ALTER TABLE public.tenant_api_keys ADD COLUMN IF NOT EXISTS permissions TEXT[] NOT NULL DEFAULT ARRAY['agents:read','calls:read','knowledge:read'];` then backfill existing rows to the integration set `ARRAY['agents:read','agents:create','agents:update','knowledge:read','knowledge:create','calls:read','calls:barge','analytics:read','crm:read','crm:write','phone:read']` (so live integrations don't break). Then `DROP FUNCTION IF EXISTS public.gateway_verify_api_key_hash(TEXT);` and recreate it returning `permissions` in addition to its current columns (read the current body in `025_activate_force_rls.sql`, copy it, add the column), re-`REVOKE ... FROM PUBLIC` and `GRANT EXECUTE ... TO markova_app`.
3. **tenant-service:** `POST /api/tenant/keys` accepts optional `permissions: string[]`; intersect with the allow list, reject unknown/forbidden scopes with `400`; `/keys/verify` returns `permissions`.
4. **Gateway `auth.middleware.ts`:** remove `|| ['*']` (use `response.data.permissions || []`); **delete the `tenantContext.role !== 'api'` bypass** so API keys go through `ROUTE_PERMISSION_MAP` with their scopes; API keys are denied on `__authenticated__`-only routes (`/v1/auth/*`, `/v1/users/*`, `/v1/sessions`, `/v1/notifications`, `/v1/onboarding`) and on anything not mapped. Set `isOwner` false for `role === 'api'` regardless of scopes.
5. Frontend key-creation UI: out of scope except sending default scopes; do not add UI.

### A8 — Hybrid auth correctness & token storage (INSA-GAP-08) — the most important functional fix

**Auth-service (cookie refresh):**
1. Helper `setRefreshCookie(res, token)`: `res.cookie('__Secure-markova_rt', token, { httpOnly: true, secure: true, sameSite: 'strict', path: '/v1/auth', domain: process.env.COOKIE_DOMAIN || undefined, maxAge: REFRESH_TOKEN_DAYS*86400000 })`; `clearRefreshCookie`. In non-production (`NODE_ENV!=='production'`) use `secure:false` and name `markova_rt` so localhost works.
2. Call it in `login`, `exchange-supabase`, `refresh`, `workspace-login`, `switch-workspace`; keep returning `refreshToken` in the JSON **only** when `ALLOW_BODY_REFRESH=true` (default `false` in production, `true` in `AUTH_MODE=local` on-prem and in tests).
3. `refresh`: read the token from the cookie first, then body (only if `ALLOW_BODY_REFRESH=true`). When it came from the cookie, require header `x-markova-csrf: 1` and an `Origin` in the allowed list (`403` otherwise). Add `cookie-parser`-equivalent parsing by hand (`req.headers.cookie` split) — no new dependency.
4. `logout` clears the cookie. CORS already has `credentials: true`; add `x-markova-csrf` to `allowedHeaders` in `kernel/security/cors-options.js` **and** the gateway `enableCors` list.
5. Gateway must forward the `cookie` and `origin` headers on `/v1/auth/*` (`proxy.util.ts` forwards only an allow-list; add `cookie`, `origin`, `x-markova-csrf`), and must forward `set-cookie` back (express-http-proxy does by default; verify).

**Client dashboard (`apps/client-dashboard/src/api/client.js`, `contexts/AuthContext.jsx`, `pages/Login.jsx`):**
1. `axios.create({ baseURL, withCredentials: true })`.
2. Access token lives **in memory** (module variable) + `sessionStorage` is NOT used. `tokenStore.get/set` operate on the variable. Remove every `localStorage` use of `token` and `refreshToken`. Keep `user` (non-secret profile) in `localStorage`.
3. New `exchangeSupabaseSession()`: `POST ${API_BASE}/v1/auth/exchange-supabase` with header `Authorization: Bearer <supabase access token>` → store returned `token` and `user`. Call it after `signInWithPassword`, after `signUp` (when a session exists), and when the Supabase OAuth redirect lands (use `supabase.auth.onAuthStateChange` `SIGNED_IN`). `login()` returns `{ data: { token, user } }` from the exchange response (the Markova token, **not** the Supabase token).
4. Response interceptor on `401`: call `POST /v1/auth/refresh` with `{}` body, `withCredentials`, header `x-markova-csrf: 1`; on success store the new token and replay; on failure clear and redirect to `/login`. On app boot (no in-memory token) attempt one silent refresh before rendering protected routes.
5. `getMe()`: call `GET /v1/users/me` with the Markova token; delete the branch that builds a user from `supabase.auth.getUser()`.
6. **Demo mode:** wrap `DEMO_CREDENTIALS`, `enterDemoMode`, the "Try demo" button and the demo fallback in `if (import.meta.env.VITE_ENABLE_DEMO === 'true')`; the production build sets it to `false`, and Vite dead-code-eliminates the branch. **Gate:** after `vite build`, `Select-String -Path apps/client-dashboard/dist -Recurse -Pattern 'MarkovaDemo2026|demo-token'` must return nothing.
7. `tokenStore.clear()` also calls `POST /v1/auth/logout` (best effort) before `supabase.auth.signOut()`.

**Admin dashboard:** move `admin_token` from `localStorage` to an in-memory variable + the same silent-refresh pattern is NOT available (platform-admin refresh does not exist) → accept re-login on reload, with a 15 min token; document this. Set `credentials: 'omit'` explicitly. Default `API_BASE` to `import.meta.env.VITE_API_BASE_URL` with **no `localhost` fallback in production builds** (throw at startup if unset when `import.meta.env.PROD`).

### A9 — Billing webhook integrity (INSA-GAP-09) `tenant-service/server.js`

1. Where `express.json()` is registered, add `verify: (req, _res, buf) => { req.rawBody = buf; }`.
2. In `/api/tenant/billing/webhooks/:provider` compute the HMAC over `req.rawBody` (bytes), not `JSON.stringify`.
3. Require a timestamp: parse `t=` from a Stripe-style header, else require `x-billing-timestamp`; reject if `abs(now - t) > 300 s` → `401`. HMAC payload becomes `${t}.${rawBody}` when `t` is present; otherwise body only (documented in `docs/insa/`).
4. Idempotency: `event_id = req.body.id || req.body.event_id`; `SET billing_evt:<provider>:<event_id> 1 NX EX 86400` in Valkey; if already set return `200 {received:true, duplicate:true}` without writing again. If Valkey is down return `503` (fail closed) so the sender retries.

### A10 — Audio file names (INSA-GAP-10) `orchestrator/main.py`

`text_hash = hmac.new(<SERVICE_AUTH_SECRET bytes>, _cache_key_input.encode(), hashlib.sha256).hexdigest()[:32]` (use `internal_auth.get_service_auth_secret()`). Add a startup task that deletes `/audio` files older than 24 h (the code at lines ~300–310 already iterates `AUDIO_DIR`; extend it, do not add a new scheduler). `StaticFiles` responses already get `Cache-Control` from the new middleware exception; set `Content-Disposition: inline`.

### A11–A12 — Reserved (no code). A12 is O3 (Supabase Auth settings).

### A13 — Admin perimeter fallback (only if D3 triggered)

In `auth.middleware.ts` admin perimeter: if `process.env.CF_ACCESS_ENFORCED === 'false'` **and** `ADMIN_ALLOWED_CIDRS` is non-empty, accept requests whose `req.ip` is in one of the CIDRs (implement a 15-line IPv4 CIDR matcher; no dependency) instead of the Cloudflare assertion. `ADMIN_ALLOWED_CIDRS` empty ⇒ admin routes fail closed. Never enable together with `CF_ACCESS_ENFORCED=true`.

### A14 — OPTIONAL P2: move `vector` out of `public`

Only if the user approves. In Profile B first: `ALTER EXTENSION vector SET SCHEMA extensions;` and `ALTER ROLE markova_app SET search_path = public, extensions;` then run the RAG gates. If any `::vector` cast breaks, revert and document `extension_in_public` as accepted.

### 5.14 — Migration `028_stage3_hardening.sql` (single file, one transaction, `BEGIN … COMMIT`)

Contents: A2 RPC, A7 column + backfill + recreated RPC. Idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`). Also add a final self-check block that raises an exception if any `public` base table lacks `relrowsecurity AND relforcerowsecurity` (the "100% FORCE RLS" claim becomes machine-enforced). Add `028` to `scripts/migrate.py` ordering only if it is not auto-discovered (check).

---

## 6. PHASE B — BUILD FIX AND TEST GATES

### B1 — Fix Vercel build (INSA-GAP-13, part 1)

Do **not** edit `package.json`.
1. Check Docker is available. Regenerate the lockfile **on Linux** so all optional platform binaries are recorded:
```powershell
docker run --rm -v "${PWD}:/w" -w /w node:24-slim sh -c "rm -f package-lock.json && npm install --package-lock-only --ignore-scripts"
```
2. Gates: `Select-String package-lock.json -Pattern 'node_modules/@rollup/rollup-linux-x64-gnu"'` must match; same for `@esbuild/linux-x64` (root and `vite/node_modules`).
3. Re-run supply-chain gates with the new lockfile: per-service `npm audit --omit=dev --audit-level=high` (7/7 exit 0) and regenerate the 3 SBOMs. If a High appears, add the minimal override in the **root** `package.json` `overrides` only (this is the one allowed manifest edit, log it).
4. Prove the build on Linux: `docker run --rm -v "${PWD}:/w" -w /w node:24-slim sh -c "npm ci --ignore-scripts=false && npm run build --workspace=apps/client-dashboard && npm run build --workspace=apps/admin-dashboard"`. Exit 0 required. Then `docker image rm node:24-slim` only if disk < 3 GB.
5. After pushing (G3), confirm with MCP `list_deployments(projectId=prj_7G7vBTEjo81snC0j4azQuEx6rEhL, branch=feat/markova-os-v1-hardening, limit=3)` that the newest is `READY`. If `ERROR`, read `list_deployment_events` and report.

### B2 — Extend the adversarial suite: `ADV-15`..`ADV-23` in `scripts/security/run_stage2_adversarial_audit.py`

Add each as its own function, same reporting style as `ADV-09`..`14`; use stdlib `http.client` for raw-path and raw-upgrade tests.

| Gate | Assertions |
| :--- | :--- |
| **ADV-15** WebSockets | Raw `GET /ws/media-stream` with `Upgrade: websocket` via gateway → `404`; direct to orchestrator → `404`/closed; `/ws/flow-monitor/<uuid>` with `Origin: https://evil.example` → rejected; `//ws/agent-test/x`, `/WS/...` → rejected; valid same-tenant flow-monitor with allowed Origin → connects. |
| **ADV-16** Campaigns | `POST /v1/campaigns` direct to orchestrator with forged `x-company-id` and no signature → `401`; with valid gateway signature but foreign `agent_id` → `404`; foreign `phone_number_id` → `404`; contact list > 1000 or non-E.164 → `422`; dialer RPC returns only running campaigns and the dialer claims a contact under `markova_app`. |
| **ADV-17** Orchestrator edge | With `ENVIRONMENT=production`: `/docs`, `/redoc`, `/openapi.json` → `404`; `/metrics` with secret unset → `404`; `/health/detailed` unsigned → `404`; `/v1/calls` unsigned → `401`; response headers contain all six security headers; gateway `/docs`, `/openapi.yaml`, `/pricing` → `404`. |
| **ADV-18** API-key scopes | Default-scope key: `GET /v1/agents` `200`; `POST /v1/keys` `403`; `PATCH /v1/keys/:id/revoke` `403`; `PUT /v1/providers/...` `403`; `POST /v1/privacy/delete` `403`; `/v1/billing/*` `403`; `/v1/users/me` `403`; creating a key with `keys:create` scope → `400`. |
| **ADV-19** Contact form | Without `CONTACT_LEAD_COMPANY_ID` → `503`; with it, lead row lands only in that company; 6th request/hour from one IP → `429`; honeypot → `200` but no row; oversize/invalid → `400`; header `x-company-id: <victim>` is ignored. |
| **ADV-20** Cookie refresh | Login sets `HttpOnly`, `Secure` (prod flag), `SameSite=Strict`, `Path=/v1/auth` cookie and returns **no** `refreshToken` in JSON when `ALLOW_BODY_REFRESH=false`; refresh without `x-markova-csrf` → `403`; wrong `Origin` → `403`; correct cookie+header → `200` and rotates cookie; replay of the old cookie revokes the family; body-token refresh → `400/401`. |
| **ADV-21** Billing webhook | Signature over raw bytes accepted; same body re-serialised with different whitespace and **same** signature → still valid only if bytes identical (differently-formatted body → `401`); timestamp older than 300 s → `401`; duplicate `event_id` → `200 duplicate`, exactly one `billing_line_items` row. |
| **ADV-22** Frontend static gates | `dist` of client-dashboard has no `MarkovaDemo2026`/`demo-token`; no `localStorage.setItem('refreshToken'`; both `vercel.json` parse and contain the six headers; admin build throws if `VITE_API_BASE_URL` unset in prod mode. |
| **ADV-23** Throttling | Valkey stopped mid-test: 6th wrong password for one `(email, ip)` still → `429` (in-memory fallback); attacker from IP-A with 25 bad passwords does **not** hard-lock the victim logging in from IP-B (victim login succeeds, possibly delayed); a spoofed `X-Forwarded-For` does not reset the counter (`TRUST_PROXY_HOPS=1`). |

Add Playwright CSP check as `scripts/security/check_frontend_csp.js` (uses root `@playwright/test`): serve `vite preview` for each app with the production vercel.json CSP injected through a tiny static server, load `/login` and the main route with a mocked API, fail on any `securitypolicyviolation` event or console CSP error.

### B3 — Pre-Docker gate (must be `exit 0`)

`node --check` on every edited JS, `npx nest build` (api-gateway), `python -m py_compile` on every edited `.py`, `node scripts/security/run_node_security_tests.js` (4/4), `python scripts/security/run_p0_security_tests.py` (7/7), the two frontend builds.

### B4 — Live Profile B (disk-safe)

Same protocol as Stage 2.1: build the 8 images sequentially, `docker builder prune -f` between builds, boot `markova-sec`, then run **in this order**: `run_live_profile_b_tests.py` (12/12), `run_stage2_adversarial_audit.py` (`23/23`). Total **35/35**. Set `ENVIRONMENT=production`, `ALLOW_BODY_REFRESH=false`, `TRUST_PROXY_HOPS=1`, `CONTACT_LEAD_COMPANY_ID=<seeded internal company>` in the test compose override for the new gates (use `docker-compose.security-test.yml` env additions; the file is already tracked). Tear down and remove `markova-sec-*:latest` images afterwards. Fix failures at the root cause; never weaken an assertion.

---

## 7. PHASE C — INFRASTRUCTURE AS CODE

### C1 — `render.yaml` (production blueprint)

1. Gateway env: `ORCHESTRATOR_URL=http://markova-orchestrator:10000` (private network; the public URL is for carriers only), `ENABLE_PUBLIC_DOCS=false`, `TRUST_PROXY_HOPS=2` (Cloudflare + Render) **only if Cloudflare is in front (D3)**, else `1`, `ALLOWED_ORIGINS=https://app.markova.tech,https://admin.markova.tech`, `CF_ACCESS_ENFORCED=true`.
2. Orchestrator env: `PROMETHEUS_SCRAPE_SECRET` (`sync: false`), `ENVIRONMENT=production`.
3. Auth env: `ALLOW_BODY_REFRESH=false`, `COOKIE_DOMAIN=.markova.tech`, `AUTH_MODE=hybrid`, `ACCESS_TOKEN_TTL=15m`.
4. Tenant env: `CONTACT_LEAD_COMPANY_ID` (`sync: false`).
5. Every DB-connected service: `DATABASE_URL` stays `sync: false` in the env group `markova-prod-core` and **must point at `markova_app` through the Supabase transaction pooler**; add a separate secret `MIGRATION_DATABASE_URL` (direct `:5432`, admin role) used only by the one-off migration job, never by services.
6. Keep `markova-ai-backend-us` out of the blueprint for the audit env (see C2).

### C2 — `render.audit.yaml`

Copy of C1 with every service renamed `markova-audit-*`, region `ohio`, `AUDIT_ENV=true`, its own env group `markova-audit-core`, no playground service, and `ALLOWED_ORIGINS=https://audit-app.markova.tech,https://audit-admin.markova.tech`.

### C3 — Hosting docs files

`apps/admin-dashboard/vercel.json` (A4), `docs/insa/network_architecture.md` records the exact proxy-hop counts and which hostnames are public vs private.

---

## 8. PHASE D — INSA DOSSIER (`docs/insa/submission/`)

Reported INSA intake items (web research; **the exact checklist must be confirmed with INSA directly, mark this in the README**): trade licence + TIN, business/design architecture, data-flow diagrams, system + network architecture diagrams, tech stack and third-party libraries, threat model, secure-coding standard, test accounts per privilege, incident response, privacy, BCDR.

Write each file **from facts in the repo and live systems only**:

| File | Source of truth |
| :--- | :--- |
| `README.md` | Index, the "Not yet verified" table, the date, the git SHA, and a note that the INSA intake checklist was not obtainable from an official source in this run. |
| `architecture_overview.md` | `render.yaml`, `docker-compose*.yml`, service READMEs. Mermaid component diagram. |
| `data_flow_diagrams.md` | Mermaid DFDs: login (Supabase → exchange → RS256), voice call (carrier → orchestrator → STT/LLM/TTS → DB), RAG ingest, outbound campaign, platform-admin impersonation. Mark each trust boundary and each data store with its classification. |
| `network_architecture.md` | Edge (Cloudflare/Vercel), gateway, private mesh, DB pooler, allow-lists, `TRUST_PROXY_HOPS`. State honestly which items are enforced in the audit env. |
| `threat_model.md` | STRIDE per service (`api-gateway`, `auth-service`, `tenant-service`, `agent-builder`, `tool-engine`, `knowledge-service`, `orchestrator`, dashboards). Map each threat to the control and to the `SEC-TC-*` / `ADV-*` gate that proves it. |
| `secure_coding_standard.md` | Condense `.agents/skills`-level rules actually followed: input validation, parameterised SQL only, no secrets in code, RLS-by-default, fail-closed, dependency policy, review gates (the 35 live gates + audits). |
| `asset_inventory_and_sbom.md` | Services, runtimes, versions, hosting; link `artifacts/sbom/*.cdx.json` (regenerated in B1). |
| `third_party_processors.md` | From code/env: Supabase, Render, Vercel, Cloudflare, Twilio, Groq, OpenAI, Hasab AI, AddisAI, ElevenLabs/Deepgram (if reachable), SMTP provider. For each: data sent, region, purpose, residency-mode behaviour. |
| `backup_and_dr.md` | **Verify first** (E1): Supabase plan tier, backup/PITR status. Write the real RPO/RTO. If the project is on the Free plan there are no managed backups — say so and record the remediation (upgrade or scheduled encrypted `pg_dump` job) as an open item. |
| `vulnerability_and_patch_management.md` | The `npm audit` / `pip-audit` cadence, the SBOM, how High/Critical are handled (SLA: Critical 48 h, High 7 d), Strix/ZAP usage, the known accepted `RES-04`. |
| `logging_and_monitoring.md` | `audit_logs` schema, hash chain, structured logs, what is and is not shipped off-host today. |
| `test_accounts_and_scope.md` | **Template only, no credentials.** Roles (`owner`, `admin`, `manager`, `supervisor`, `agent`, `analyst`, `developer`, `viewer`, platform operator), in-scope hostnames, out-of-scope list (`ai call center/`, playground, third-party services), and the channel to deliver passwords/TOTP seeds (out-of-band, never in git). |
| `rules_of_engagement.md` | Template: testing window, source IPs, rate limits, no-DoS, data handling, contact + escalation, stop conditions. |
| `submission_checklist.md` | Administrative items the user must supply (licence, TIN, request letter) and a tick list tying each INSA artefact to a file. |

Also update the six existing `docs/insa/*.md` where Stage 3 changes the facts (cookie refresh in `encryption_spec`/`rbac_matrix`, API-key scopes in `rbac_matrix`, edge guard + docs disabled in a new "HTTP hardening" section of `encryption_spec` or `network_architecture`, billing webhook replay protection, contact-form isolation in `privacy_impact`). Run a line-by-line parity check against the code before finishing.

---

## 9. PHASE E — AUDIT ENVIRONMENT 🛑 (needs the user's approval for cost and cloud mutation)

Neon must first post a short summary of D1–D4 and the costs, then wait for "yes".

### E0 — Read-only baseline (no approval needed)
- `Resolve-DnsName -Type NS markova.tech` and `Resolve-DnsName api.markova.tech`, `app.markova.tech`, `admin.markova.tech` → record where DNS lives and what each name points to. Decides D3.
- Supabase MCP: `get_project`/`list_projects`; check plan/backup facts available through the MCP; otherwise ask the user to read **Settings → Billing** and **Database → Backups** and paste the plan name only.
- If `$env:RENDER_API_KEY` exists: run a read-only script `scripts/ops/render_inventory.py` (GET `/v1/services`) that prints only service name, type (`web`/`pserv`), region, URL, auto-deploy branch. **No env var values.** If the key does not exist: ask the user to export it in their shell, or to screenshot the Render dashboard service list.

### E1 — Supabase audit project 🛑
1. `create_project` named `markova-os-audit`, region `us-east-2` (D4), org `rikvxcchmythmwndwruv`; wait for `ACTIVE_HEALTHY` (poll `get_project`).
2. Apply migrations `000`–`028` using `python scripts/migrate.py` over the **direct** `:5432` URL taken from `$env:AUDIT_MIGRATION_DATABASE_URL` (user-supplied). Do not use `apply_migration` for these (scripts handles `CREATE INDEX CONCURRENTLY` in `027`).
3. Set the `markova_app` password **locally** (generate with Python `secrets`, apply via a local `psql`/script using the admin URL, store only in the user's password manager and the Render env group). Never pass it through MCP.
4. MCP verifications (read-only): `execute_sql` → `markova_app` has `rolsuper=false, rolbypassrls=false`; all public base tables have `relrowsecurity AND relforcerowsecurity` (**0** exceptions); the 12+ `SECURITY DEFINER` RPCs exist with `search_path` pinned; `get_advisors(security)` → **0 ERROR**.
5. Seed synthetic data with `scripts/security/seed-test-tenants.py` (two tenants + the role accounts + platform operator with TOTP) and `seed-internal-company.py`. Never seed from live data.

### E2 — Render audit services 🛑
User creates a Blueprint from `render.audit.yaml` (dashboard) or Neon uses the Render API with the user's key. Verify (read-only): five internal services are `pserv` with **no** `*.onrender.com` URL; gateway/orchestrator health `200`; `DATABASE_URL` host is the pooler and the user is `markova_app.<ref>` (check the **username prefix only** through the service log line, never print the URL).

### E3 — Vercel audit projects 🛑
Using the Vercel MCP (after approval):
1. `create_project` `markova-audit-client-dashboard` (repo `markova-technologies/markova-os`, root `apps/client-dashboard`, framework `vite`, branch `feat/markova-os-v1-hardening`) and `markova-audit-admin-dashboard` (root `apps/admin-dashboard`).
2. `create_project_env` for each (target `production`+`preview`): `VITE_API_URL`/`VITE_API_BASE_URL=https://audit-api.markova.tech`, `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` = **audit** project's values, `VITE_ENABLE_DEMO=false`. Anon key and URL come from `get_project_url` / `get_publishable_keys` of the **audit** Supabase project (these are public-by-design keys, still do not echo them in chat).
3. `add_project_domain` `audit-app.markova.tech` and `audit-admin.markova.tech`; the user adds the DNS records Vercel returns.
4. `list_deployments` until `READY`; `get_deployment` to confirm commit SHA = branch head.

### E4 — Cloudflare 🛑 (user checklist; Neon writes it as `docs/insa/cloudflare_runbook.md` with the exact values)
1. Proxy `audit-api`, `audit-app`, `audit-admin`.
2. **SSL/TLS:** Full (strict), minimum TLS 1.2 (1.3 enabled), HSTS on, Always-HTTPS.
3. **Authenticated Origin Pulls:** enable on the Render origin hostname for gateway and orchestrator (per-zone certificate); confirm the origin rejects direct hits (the Render `*.onrender.com` URL of those two public services still exists — document it and add the orchestrator check below).
4. **Access (Zero Trust):** one application covering `audit-admin.*` **and** `audit-api.*/v1/admin*` + `/v1/auth/admin*`; policy = operator emails + MFA. Set `CLOUDFLARE_ACCESS_TEAM_DOMAIN` and `CLOUDFLARE_ACCESS_AUD` on the gateway (names already used by `cloudflare-access.util.ts`; confirm in that file).
5. **WAF custom rules:** on `audit-api`, allow only `/v1/*`, `/api/*`, `/health`, `/ws/*` plus the carrier paths (`/incoming-call`, `/handle-input`, `/stream-response`, `/sip-response`, `/twilio/*`); rate-limit `/v1/auth/*` 20/min/IP; block known scanners **except** the INSA RoE source IPs (add when INSA provides them).
6. Because carriers hit the orchestrator's origin directly, keep Twilio signature + HMAC enforcement (already enforced in code, proven by `SEC-TC-10/29/30`).
7. If any of the above is not possible, write it as **"not enforced"** in the dossier and rely on A13 (D3).

### E5 — Supabase Auth settings 🛑 (dashboard, user) — closes INSA-GAP-12
Auth → Providers → Email: minimum password length **12**, require lower/upper/digit/symbol; enable **Leaked password protection** (Pro plan; if on Free, record it as an accepted gap and note the compensating control that Markova-native `register` enforces the policy). Auth → URL configuration: site URL and redirect allow-list = audit hostnames only. Auth → Settings: disable "Allow new users to sign up" only if invitations-only is intended (ask the user). Then Neon proves it black-box: a sign-up with `abc12345` against the audit project's Auth endpoint must return `422`/`weak_password` (read the anon key from the environment, do not print it).
Also: **Database → API settings → disable the Data API** (or confirm no exposed schema) — and prove with MCP/curl that `GET <supabase-url>/rest/v1/users` with the anon key returns `401/404`, not rows.

### E6 — Deploy and smoke 🛑
Merge is **not** needed: Render and Vercel audit services deploy from the branch. Run `scripts/security/smoke_audit_env.py` (new, black-box): login via Supabase → exchange → `/v1/users/me`; tenant isolation (A cannot read B); platform-admin login through Access (manual TOTP step); a sandbox `test-call`; a sandbox campaign; a billing webhook with a valid signature (secret from env); all responses carry the security headers.

### E7 — Backups & monitoring facts
Record in `backup_and_dr.md`: plan tier, backup frequency/retention from the dashboard (user-confirmed), restore drill result (restore the audit project backup into a throwaway project if the plan allows; otherwise state "not performed"). Log drain: if Render log streams / Supabase log drain are not configured, list them under open items — do not claim SIEM retention.

---

## 10. PHASE F — EXTERNAL VERIFICATION (rehearsal of what INSA will do)

Use the audit environment URLs only. Respect the disk protocol (pull one image at a time, remove after).

| Step | Tool | Pass criteria |
| :--- | :--- | :--- |
| **F1 Headers** | `scripts/security/check_headers.py` (new, stdlib): GET `/`, `/login`, `/v1/health`, `/health` on all 4 hostnames | Six headers present on every response; no `Server`/`X-Powered-By` version leak; CORS preflight from `https://evil.example` gets no `Access-Control-Allow-Origin`. |
| **F2 TLS** | `docker run --rm drwetter/testssl.sh --quiet --color 0 <host>` (≈150 MB) | TLS 1.2+ only, no weak ciphers, valid chain, HSTS ≥ 1 y; record grade. Remove the image. |
| **F3 DAST** | OWASP ZAP baseline + API scan: `docker run --rm -v "${PWD}/artifacts:/zap/wrk" ghcr.io/zaproxy/zaproxy:stable zap-api-scan.py -t /zap/wrk/openapi.yaml -f openapi -r zap-api.html` against `audit-api` with an **owner test token from env**, then `zap-baseline.py` against `audit-app`. If the image will not fit on disk, STOP and report; do not skip silently. | 0 High; every Medium triaged in `docs/insa/INSA_PRE_CERTIFICATION_READINESS_REPORT.md` (fix or justify). Delete the image afterwards. |
| **F4 Autonomous** | `strix` 1.7.0 only if the user has completed `strix auth` / set `STRIX_LLM`; check with `strix --version` and the config file **existence** only | If not authenticated: record "not run" honestly. Never fabricate output. |
| **F5 Authz diff** | `scripts/security/run_live_profile_b_tests.py` and `run_stage2_adversarial_audit.py` re-pointed at the audit URLs via env (`TARGET_BASE_URL`) with tenant tokens from env | Same 35 gates pass against the real cloud topology (this proves Render/Cloudflare/Supabase pooler behaviour, which Docker cannot). Gates that need local-only fixtures are skipped explicitly and listed. |

Fix any finding at the root cause, re-run the affected gate, and repeat F until clean. Every fix gets an `.agents/errors_and_learnings.md` entry.

---

## 11. PHASE G — REPORT, LOGS, COMMIT

1. Update `docs/insa/INSA_PRE_CERTIFICATION_READINESS_REPORT.md` to v3: new gates table (35 + F results), findings `INSA-GAP-01..13` with evidence, the honest "Not yet verified / not enforced" list (Cloudflare mTLS, leaked-password protection, log drain, Strix, restore drill — whichever apply), and the verdict. Mirror byte-for-byte to `artifacts/INSA_PRE_CERTIFICATION_READINESS_REPORT.md`.
2. Prepend the Stage 3 entry to `.agents/errors_and_learnings.md`; append the turn to `.agents/skills/Memory/memory.md`.
3. Stage explicitly (`git add <paths>`), commit `security(stage3): INSA submission readiness — close INSA-GAP-01..13`, `git push origin feat/markova-os-v1-hardening`, confirm `git status -sb` is clean apart from the two known untracked paths, and confirm with `list_deployments` that the Vercel branch build is `READY`.

---

## 12. PHASE H — PRODUCTION CUTOVER RUNBOOK (🛑 user-gated; Neon prepares, user executes or explicitly approves each step)

H1. **Pre-flight (read-only):** Supabase plan/backups confirmed, fresh logical backup taken **before anything** (`pg_dump -Fc` over direct `:5432` using the user's env var; verify with `pg_restore --list`), Render inventory shows what is still `web` vs `pserv`, Vercel production env values reviewed (names only).
H2. **Cutover order:** (1) maintenance notice; (2) run `python scripts/migrate.py` (024→028) on the prod direct URL; (3) create/alter `markova_app`, set password locally; (4) MCP verification queries from E1.4 on prod; (5) switch Render env group `DATABASE_URL` to `markova_app` pooler URL; (6) deploy gateway + auth + tenant + builder + tool + knowledge + orchestrator from the merged commit; (7) deploy Vercel client (+ new admin project); (8) Cloudflare Access/AOP/WAF per E4; (9) run `smoke_audit_env.py` against prod; (10) end maintenance.
H3. **Rollback (prepare as `infrastructure/migrations/rollback/025_028_rollback.sql` + `docs/insa/rollback_runbook.md`):** switch `DATABASE_URL` back to the previous admin role; redeploy previous Render/Vercel releases (Vercel rollback candidate: `dpl_3zRxMs4G7DG8YFs8abzig4V4iM32`); `ALTER TABLE ... NO FORCE ROW LEVEL SECURITY` for the 62 tables is the emergency switch; migrations are additive so data is untouched.
**Merging to `main` is the user's decision. Neon never merges.**

---

## 13. DEFINITION OF DONE — "READY TO SUBMIT TO INSA"

All must be true and evidenced in the report:

1. `35/35` live gates on Docker Profile B **and** green against the audit environment (F5).
2. Audit environment live on Render (internal services private), Vercel (both dashboards `READY`), Supabase (`markova_app`, 100 % FORCE RLS, advisor `0 ERROR`).
3. External scans: headers clean; TLS clean; ZAP 0 High; all Mediums fixed or justified in writing.
4. `npm audit` 0 High/Critical on 7 packages, `pip-audit` clean, SBOMs regenerated on the final lockfile.
5. Dossier complete (§8) with every claim matching code; every "not enforced / not verified" item listed openly.
6. User has supplied licence/TIN/request letter and confirmed the INSA intake checklist directly with INSA.
7. Production cutover runbook and rollback prepared (§12). Production cutover itself can happen before or after INSA's testing, at the user's choice (D1).

**Expect a retest loop:** INSA will return findings. Keep the audit environment alive, fix at the root cause, re-run the full 35 gates + F, and update the report before each resubmission.

---

## 14. STOP-AND-ASK TRIGGERS

Stop and report (do not continue) if: any gate fails twice after a root-cause fix; a step needs a secret not in the environment; disk C: < 1.5 GB; an MCP call returns data that contradicts §1 (the world changed — re-plan); a Cloudflare/Render capability is missing; any step would modify `main`, `ai call center/`, or a manifest outside the explicit exceptions; or the user has not approved a 🛑 step.
