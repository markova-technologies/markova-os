# Markova OS V1 — INSA Security Assessment & Licensing Submission Dossier

**Target Branch:** `feat/markova-os-v1-insa-stage3`  
**Target Evaluation Profile:** Profile 1 — Commercial Cloud SaaS (separate isolated Audit Environment `audit-*.markova.tech`)  
**Dossier Prepared:** `2026-12-07`  

> **Regulatory Transparency Notice:** The exact administrative intake checklist on `insa.gov.et` was not directly downloadable during this automated run (details in §2 of the Stage 3 blueprint came from secondary web summaries of INSA software audit requirements). The technical deliverables below cover every standard INSA security architecture, DFD, threat model, SDLC, VAPT, and operational control; the administrative items (`submission_checklist.md`) **must be confirmed directly with INSA before filing**.

---

## 1. Dossier Document Index

| Document | Purpose |
| :--- | :--- |
| [architecture_overview.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/architecture_overview.md) | V1 7-microservice + 2-dashboard architecture, isolation boundaries, and out-of-scope exclusions (`ai call center/`, `_quarantine/`). |
| [data_flow_diagrams.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/data_flow_diagrams.md) | Trust boundaries and end-to-end Mermaid DFDs for auth, voice calls, RAG ingest, outbound campaigns, and operator impersonation. |
| [network_architecture.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/network_architecture.md) | Edge CDN/TLS, Cloudflare Access, Render private mesh, Supabase `:6432`/`:5432` port separation, and proxy-hop accounting. |
| [threat_model.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/threat_model.md) | Per-service STRIDE analysis mapped to implemented controls and verified `SEC-TC` / `ADV` test gates. |
| [secure_coding_standard.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/secure_coding_standard.md) | Enforced engineering rules (parameterized SQL, transaction-local RLS, fail-closed auth/HMAC, dependency audit & SBOM gates). |
| [asset_inventory_and_sbom.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/asset_inventory_and_sbom.md) | Complete runtime/component inventory and CycloneDX 1.5 SBOM pointers (`artifacts/sbom/`). |
| [third_party_processors.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/third_party_processors.md) | Upstream cloud/AI/telephony sub-processors, data sent, hosting regions, and `DATA_RESIDENCY_MODE=true` behavior. |
| [backup_and_dr.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/backup_and_dr.md) | Verified backup status, logical `pg_dump`/`pg_restore` procedure, RPO/RTO posture, and open PITR items. |
| [vulnerability_and_patch_management.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/vulnerability_and_patch_management.md) | SCA cadence (`npm audit` / `pip-audit`), remediation SLAs, DAST/Strix pipeline, and documented moderate-only acceptances (`RES-04`). |
| [logging_and_monitoring.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/logging_and_monitoring.md) | Hash-chained `audit_logs`, structured telemetry, metrics protection, and deployment-time SIEM drain status. |
| [test_accounts_and_scope.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/test_accounts_and_scope.md) | Audit scope boundaries, role matrix for VAPT test accounts, and out-of-band credential delivery rules. |
| [rules_of_engagement.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/rules_of_engagement.md) | Pre-engagement testing window, source IP rules, no-DoS constraints, and emergency stop contacts. |
| [submission_checklist.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/submission/submission_checklist.md) | Administrative + technical readiness sign-off checklist. |

Also see the 6 technical reference specifications in `docs/insa/`: [encryption_spec.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/encryption_spec.md), [rbac_matrix.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/rbac_matrix.md), [data_residency.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/data_residency.md), [audit_log_schema.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/audit_log_schema.md), [incident_response.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/incident_response.md), and [privacy_impact.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/privacy_impact.md).

---

## 2. Not Yet Verified / Pending Live Cloud Provisioning

| Item | Current Reality | Required Owner Action |
| :--- | :--- | :--- |
| **Isolated Audit Environment (`E1`–`E6`)** | Code and `render.audit.yaml` are prepared; live audit cloud resources (`markova-os-audit` Supabase, `markova-audit-*` Render, audit Vercel projects) await explicit owner budget approval. | Approve Phase E provisioning and supply `RENDER_API_KEY` + migration URLs. |
| **Cloudflare AOP (mTLS) & Zero Trust Access Policy (`E4`)** | DNS (`nataly.ns.cloudflare.com`, `kenneth.ns.cloudflare.com`) confirmed on Cloudflare; Access AUD/Team Domain & mTLS toggles on live Render origins are **not yet verified**. | Follow [cloudflare_runbook.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/cloudflare_runbook.md) and provide `CLOUDFLARE_ACCESS_AUD` + `CLOUDFLARE_TEAM_DOMAIN`. |
| **Render Live Mesh State (`E0`)** | No Render MCP is available and `RENDER_API_KEY` has not yet been provided in shell; whether existing prod services are already converted from `web` to `pserv` is **unverified**. | Export `RENDER_API_KEY` and run read-only inventory script, or verify in Render Dashboard. |
| **Supabase Billing Tier, PITR & Leaked Password Toggle (`E5`, `E7`)** | Live `markova-os` advisor reports `auth_leaked_password_protection` disabled (`WARN`); Supabase billing tier & automated PITR status are **not yet verified** via API. | Confirm plan tier in Supabase Dashboard -> Settings -> Billing & Database -> Backups. |
| **External DAST (OWASP ZAP / `testssl.sh` / Strix)** | Dockerized internal/edge suite runs locally; external cloud ZAP + TLS scan (`F1`–`F5`) runs after Phase E audit URLs are live. | Approve Phase E, then execute Phase F against `audit-*.markova.tech`. |
| **Off-Host SIEM / WORM Archival (`RES-05`)** | PostgreSQL `public.audit_logs` hash chain + structured stdout logging are active in code; external SIEM/S3 Object Lock drain is **not provisioned** yet. | Configure Render log drain & scheduled encrypted `pg_dump` WORM archival in target env. |
| **INSA Official Administrative Form List** | Secondary references collected; exact current form bundle / stamp rules from `insa.gov.et` / Wello Sefer intake desk **not verified**. | Confirm directly with INSA intake office prior to submission. |
