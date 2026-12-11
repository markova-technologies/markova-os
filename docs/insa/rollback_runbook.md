# Stage 3 Production Cutover & Emergency Rollback Runbook

**Pre-Requisite:** Execute ONLY after Phase F audit-environment verification passes and CTO approves cutover in chat.

---

## 1. Cutover Sequence (Zero Unbacked Changes)
1. **Take Pre-Cutover Backup (`H1`):**
   ```powershell
   pg_dump -Fc --no-owner --no-acl $env:DIRECT_DATABASE_URL -f markova_pre_stage3.dump
   pg_restore --list markova_pre_stage3.dump | Select-Object -First 20
   ```
2. **Announce Maintenance Window.**
3. **Apply Migrations `024`–`028` over Direct Port `:5432`:**
   ```powershell
   python scripts/migrate.py --url $env:MIGRATION_DATABASE_URL
   ```
4. **Provision Runtime Role `markova_app` Password:**
   - Set a strong random password for `markova_app` locally over `:5432` (never printed or committed).
   - Seed internal lead company (`python scripts/security/seed-internal-company.py`) and set `CONTACT_LEAD_COMPANY_ID`.
5. **Verify DB State (Read-Only):** Confirm `markova_app` has `rolsuper=false, rolbypassrls=false`, `100%` of public tables have `relrowsecurity AND relforcerowsecurity`, `SECURITY DEFINER` RPCs exist, and Security Advisor reports `0 ERROR`.
6. **Switch Render Env Group `markova-prod-core`:** Point `DATABASE_URL` at `markova_app` via Supabase transaction pooler `:6543`.
7. **Deploy Services & Frontends:** Deploy all 7 Render services (`render.yaml`), deploy Vercel `markova-os-client-dashboard` + `markova-admin-dashboard` (`VITE_ENABLE_DEMO=false`), and verify Cloudflare settings (`cloudflare_runbook.md`).
8. **Run Post-Cutover Smoke (`scripts/security/smoke_audit_env.py`)**, then close maintenance window.

---

## 2. Emergency Rollback Procedure (`H3`)
If cutover causes unexpected production regressions that cannot be resolved forward safely:
1. **Restore Runtime DB Connection Role:** Temporarily switch `markova-prod-core` `DATABASE_URL` back to the pre-cutover role over `:6543`.
2. **Disable `FORCE RLS` Guard (if required by legacy query compatibility):**
   Execute [025_028_rollback.sql](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/infrastructure/migrations/rollback/025_028_rollback.sql) against `:5432`. Migrations `024`–`028` are additive schema/function changes, so existing tenant rows remain completely intact.
3. **Revert Application Deployments:**
   - **Render:** Trigger rollback to the previous green deploy on affected services.
   - **Vercel (`client-dashboard`):** Promote known-good production deployment candidate **`dpl_3zRxMs4G7DG8YFs8abzig4V4iM32`**.
4. **Post-Rollback Verification:** Confirm health endpoints (`200`) and tenant login flow, then log root cause in `.agents/errors_and_learnings.md`.
