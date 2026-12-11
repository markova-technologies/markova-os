# Markova OS V1 — Secure Coding & SDLC Verification Standard

Every pull request targeting the V1 platform adheres to these mandatory engineering standards verified by automated CI/security gates:

1. **Tenant Isolation by Default (Zero Trust Data Layer):**
   - Every PostgreSQL query executes as `markova_app` (`NOSUPERUSER NOBYPASSRLS`) with transaction-local `SELECT set_config('app.current_tenant', $1, true)` via `rls-pool.js` (Node) or `tenant_db.py` (Python).
   - Never inject dead/unreferenced CTEs alongside `INSERT`/`UPDATE` statements (PostgreSQL 12+ planner eliminates unused CTEs before `WITH CHECK` RLS evaluation).
   - Pre-tenant lookups and platform-operator summaries use strictly narrow `SECURITY DEFINER` RPCs with pinned `SET search_path = public, pg_temp` and `REVOKE ALL FROM PUBLIC`.
2. **Parameterized Queries Only:** All Node (`pg`) and Python (`asyncpg` / `psycopg2`) SQL queries use positional bind parameters (`$1`, `%s`). Dynamic SQL interpolation of user input is forbidden.
3. **Fail-Closed Configuration & Cryptography:**
   - Services refuse startup when `SERVICE_AUTH_SECRET` (`< 32` chars or default), `VAULT_MASTER_KEY` (`< 64` hex chars), or `DATABASE_URL` are missing.
   - All tenant third-party credentials use cross-language `LocalVault` (`v1:gcm:` `AES-256-GCM` + `HKDF-SHA256`), return `••••<last4>` write-only masks, and reject placeholder overwrites (`400`).
   - All inter-service signatures, Twilio webhooks, billing webhooks (`req.rawBody`), and `/metrics` tokens use constant-time comparison (`crypto.timingSafeEqual` / `hmac.compare_digest`).
4. **EdgeCanonicalization & Default-Deny Authorization:**
   - Route gates canonicalize multi-slashes and ASCII case prior to public/admin/RBAC evaluation.
   - Unmapped gateway `/v1/*` and `/api/*` endpoints fail closed (`403`); internal routes (`*/keys/verify`) are blocked externally.
5. **Input Validation & Egress Protection:**
   - Outbound URLs validate scheme (`https` in prod), canonical IP, DNS resolution targets, and `maxRedirects: 0` against private/metadata ranges (`safe-http.js`).
   - Uploaded documents undergo extension allowlist, magic-byte inspection, zip-ratio limits, and prompt-injection fence stripping (`parsers.py`).
6. **Zero Secrets in Repository & Bundles:**
   - `.env*`, `*.pem`, `*.key`, and test databases are gitignored; client production builds compile with `VITE_ENABLE_DEMO=false` (verified zero demo strings in `dist/`).
7. **Continuous Dependency & Security Regression Gates:**
   - Before any release: Node & Python P0 security suites (`11/11`), full isolated Docker `Profile B` verification (`12/12` `SEC-TC` + `23/23` `ADV`), Linux lockfile parity build, `npm audit --omit=dev --audit-level=high` (`0`), `pip-audit` (`0`), and CycloneDX 1.5 SBOM generation.
