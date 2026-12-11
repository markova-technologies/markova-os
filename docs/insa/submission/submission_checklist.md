# Markova OS V1 — INSA Security Assessment Submission Checklist

**Classification:** INSA Submission Dossier (Artifact 13 — Readiness Index)
**Branch:** `feat/markova-os-v1-insa-stage3`

## 1. Dossier Artifact Completeness

| # | Document | Path | Verification Status |
|---|---|---|---|
| 01 | Submission Overview & Index | `docs/insa/submission/README.md` | Present (Stage 3) |
| 02 | Architecture Overview | `docs/insa/submission/architecture_overview.md` | Present (Stage 3) |
| 03 | Data Flow Diagrams | `docs/insa/submission/data_flow_diagrams.md` | Present (Stage 3) |
| 04 | Network Architecture | `docs/insa/submission/network_architecture.md` | Present (Stage 3) |
| 05 | Threat Model (STRIDE) | `docs/insa/submission/threat_model.md` | Present (Stage 3) |
| 06 | Secure Coding Standard | `docs/insa/submission/secure_coding_standard.md` | Present (Stage 3) |
| 07 | Third-Party Processors | `docs/insa/submission/third_party_processors.md` | Present (Stage 3) |
| 08 | Asset Inventory & SBOMs | `docs/insa/submission/asset_inventory_and_sbom.md` | Present (Stage 3) |
| 09 | Backup & Disaster Recovery | `docs/insa/submission/backup_and_dr.md` | Present (Stage 3) |
| 10 | Vulnerability & Patch Policy | `docs/insa/submission/vulnerability_and_patch_management.md` | Present (Stage 3) |
| 11 | Logging & Monitoring Spec | `docs/insa/submission/logging_and_monitoring.md` | Present (Stage 3) |
| 12 | Test Accounts & Scope | `docs/insa/submission/test_accounts_and_scope.md` | Present (Stage 3) |
| 13 | Rules of Engagement | `docs/insa/submission/rules_of_engagement.md` | Present (Stage 3) |
| 14 | Submission Checklist (this file) | `docs/insa/submission/submission_checklist.md` | Present (Stage 3) |

## 2. Core Technical & Policy Controls

| Control Area | Supporting Artifact / Proof | Status |
|---|---|---|
| Tenant Isolation & FORCE RLS (`025` + `028`) | `infrastructure/migrations/025_activate_force_rls.sql`, `028_stage3_hardening.sql` | Migration authored; Profile B verification pending Docker run |
| Zero-Trust Internal HMAC + RS256 JWT + Scoped API Keys | `auth.middleware.ts`, `internal_auth.py`, `tenant-service/server.js` | Unit/Build PASS; Live Profile B run pending |
| HttpOnly Cookie Refresh + CSRF + In-Memory Token | `auth-service/server.js`, `client.js`, `api.js` | Unit/Build PASS; Playwright CSP running |
| Frontend CSP & Zero Demo Leakage | `apps/client-dashboard/vercel.json`, `apps/admin-dashboard/vercel.json` | Zero demo literals in `client-dashboard/dist`; Playwright check running |
| Rollback & Break-Glass SQL | `infrastructure/migrations/rollback/025_028_rollback.sql`, `docs/insa/rollback_runbook.md` | Authored |
| Cloud Staging Environment (`render.audit.yaml`, CF Access `admin.markova.tech`, Supabase PITR) | `render.yaml`, `render.audit.yaml`, `docs/insa/cloudflare_runbook.md` | `[Pending Phase E User Approval & Cloud Provisioning]` |
