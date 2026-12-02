# MARKOVA OS V1 — Pre-INSA Certification Red-Team & Audit Handoff Brief

This handoff brief is designed for the **final high-stakes Pre-INSA Mock Certification Audit** after Step 1 hardening (`feat/markova-os-v1-hardening`) is deployed to an isolated **Staging** environment (or booted locally online via `docker-compose.security-test.yml --profile full`).

---

## 1. Recommended Model & Execution Mode

| Phase | Recommended Model | Why |
| :--- | :--- | :--- |
| **Step 1 (Already Completed Here)** | **Gemini 4 Neon (High)** | Fast, high-throughput code implementation, build verification, Supabase MCP catalog inspection, and documentation alignment. |
| **Step 2A — Live Deployment & Automated VAPT Execution** | **Gemini 4 Carbon (High)** + `/goal` | Strongest balance of deep multi-file reasoning, live Docker/Staging debugging, Strix `1.7.0` triage, and verifying `SEC-TC-01..31` against live HTTP/DB targets without over-spending quota. |
| **Step 2B — Final Pre-INSA Mock Certification Sign-Off** | **Gemini 4 Argon** *(or **Carbon** + `/boost`)* | Best choice for adversarial red-teaming, cross-checking every single line of `docs/insa/*` against live VAPT evidence, hunting subtle auth/RLS/crypto edge cases, and issuing an independent **GO / NO-GO** verdict before submitting to INSA. |

> **Recommendation:** Use **Gemini 4 Carbon** with **`/boost`** for the full Mock INSA Pre-Certification Audit once Staging / Docker `Profile B` is live (or **Gemini 4 Argon** specifically for the final adversarial red-team review). Do **not** spend Argon/Carbon until the live target is actually running and reachable.

---

## 2. Live Production Supabase Findings Captured via MCP (`xrawhqzcptvzyobgoxqw`)

Verified via `supabase_mcp` `get_advisors(type="security")` after Stage 1 zero-downtime remediation (`2026-12-01`, Postgres `17.6.1.155`, `us-east-2`, `ACTIVE_HEALTHY`):
1. **RESOLVED (`rls_disabled_in_public` — `30 ERRORs -> 0 ERRORs`):** Applied `lock_postgrest_and_pin_function_search_paths` via `supabase_mcp` to revoke direct PostgREST `anon`/`authenticated` access and enable RLS on all public tables.
2. **RESOLVED (`function_search_path_mutable` — `6 WARNs -> 0 WARNs` & `*_security_definer_function_executable` — `2 WARNs -> 0 WARNs`):** Pinned `search_path` on all 6 public functions, revoked direct PostgREST RPC execute on `public.handle_new_user()`, and applied `fix_audit_log_chain_hash_trigger` to repair `public.fn_audit_log_chain_hash()`.
3. **REMAINING 1-CLICK SUPABASE DASHBOARD TOGGLE (`auth_leaked_password_protection` — 1 WARN):** Enable HaveIBeenPwned leaked-password protection in Supabase Auth Dashboard -> Settings -> Password Protection (requires Pro tier if on Free tier; `extension_in_public` for `vector` is standard where existing columns reference `public.vector`).
4. **Deployment Cutover Status:** Migrations `024`–`027` + non-superuser `markova_app` (`NOBYPASSRLS`) `FORCE RLS` over PgBouncer `:6432` are verified 100% passing in isolated Docker `Profile B` and queued for Staging/Production rollout when `feat/markova-os-v1-hardening` is merged.

---

## 3. Prerequisites Before Starting the Carbon / Argon Audit

1. **Merge/Deploy `feat/markova-os-v1-hardening` to an isolated Staging environment** (or boot `docker compose -p markova-sec -f docker-compose.security-test.yml --profile full up -d --build` once online).
2. **Apply migrations `024`–`027` over direct port `:5432`** (`python scripts/migrate.py`) on Staging (or backup + apply to Prod when approved) and switch runtime `DATABASE_URL` to `markova_app`.
3. **Re-run Supabase Security Advisor (`get_advisors`)** and confirm `rls_disabled_in_public == 0`, `function_search_path_mutable == 0`, and `*_security_definer_function_executable == 0`.
4. **Rotate all local `.env` production credentials** (`CTO-DEC-10`) and enable Supabase Auth Leaked Password Protection + PITR / encrypted `pg_dump` backups (`CTO-DEC-11`).
5. **Provision Render Private Services + Cloudflare Authenticated Origin Pulls (mTLS)** (`P0-SEC-007`) OR deploy sovereign on-prem Docker Compose on domestic Ethiopian infrastructure if applying for regulated bank/telecom INSA clearance.

---

## 4. Exact Copy-Paste Prompt for Gemini 4 Carbon / Argon

```text
/boost
Act as an independent Principal INSA VAPT Lead Auditor & Application Security Architect.
Perform a strict, evidence-based Mock INSA Pre-Certification Security Audit of MARKOVA OS V1 on branch `feat/markova-os-v1-hardening` and its live isolated Staging / Docker `Profile B` deployment.

Scope & Mandatory Verification Tasks:
1. Run `npm audit --audit-level=high` and `pip-audit` across all 7 active V1 services + 2 frontends (confirm 0 unpatched High/Critical CVEs and generate SBOM).
2. Execute the full isolated Docker `Profile B` stack (`docker-compose.security-test.yml --profile full`) and run all deterministic `SEC-TC-01` through `SEC-TC-31` assertions as runtime role `markova_app` over PgBouncer `:6432`.
3. Execute Strix 1.7.0 combined white-box + black-box scan against a disposable `git worktree` and `http://host.docker.internal:18000` using `scripts/security/strix-blackbox-tenant-b.md`, verifying BOTH `exit_code == 0` AND `run.json` `.status == "completed"`, and zero `FLAG{TENANT_A_*}` disclosures.
4. Verify live HTTP security headers (`HSTS`, `CSP`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, zero `X-Powered-By`), strict CORS origin rejection, brute-force account lockout (`429` + `Retry-After` + `AUTH_LOCKOUT`), `POST /v1/privacy/delete` RLS erasure, and TLS 1.3 cipher strength.
5. Re-run `supabase_mcp` `get_advisors(type="security")` after migrations `024`–`027` and verify ZERO `ERROR` advisories remain.
6. Audit all 6 documents in `docs/insa/` line-by-line against observed live system behavior to confirm 0 discrepancies.

Deliverable: Produce `artifacts/INSA_PRE_CERTIFICATION_READINESS_REPORT.md` with an unambiguous GO / NO-GO verdict, residual risk register, and closure evidence links. Do NOT approve GO if any Critical, High, RLS, or documentation-mismatch finding remains.
```
