# Markova OS V1 — Backup, Recovery & Disaster Recovery Plan

**Classification:** INSA Submission Dossier (Artifact 08)
**Status:** `[Local Schema & Rollback Runbook Verified; Managed PITR Pending Phase E Confirmation]`

## 1. Recovery Objectives (Target SLA)

| Tier | Component | Target RPO | Target RTO | Mechanism |
|---|---|---|---|---|
| Tier 0 | Primary PostgreSQL Database (`public.*`) | <= 5 minutes (PITR) | <= 30 minutes | Supabase Managed PITR + Daily logical backups (Phase E confirmation required) |
| Tier 1 | Application Containers (`api-gateway`, `auth-service`, `tenant-service`, `orchestrator`) | 0 (stateless) | <= 5 minutes | Render redeploy / Git rollback via `render.yaml` |
| Tier 2 | Frontend SPAs (`client-dashboard`, `admin-dashboard`) | 0 (Git immutable) | <= 2 minutes | Vercel Instant Rollback to prior deployment |
| Tier 3 | Ephemeral Rate-Limit / Session State (Valkey) | Best effort / fail-closed auth & rate fallback | <= 5 minutes | Render Key-Value restart; gateway switches to in-memory limiter (`rate-limiter.service.ts`), auth fail-closes sensitive checks |

## 2. Schema & Security Migration Rollback

- Forward security migrations (`infrastructure/migrations/025_activate_force_rls.sql`, `028_stage3_hardening.sql`) enforce strict RLS (`ENABLE + FORCE ROW LEVEL SECURITY`) across all tenant-scoped tables.
- Emergency rollback script `infrastructure/migrations/rollback/025_028_rollback.sql` and operational runbook [rollback_runbook.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/rollback_runbook.md) provide controlled break-glass `NO FORCE ROW LEVEL SECURITY` recovery ONLY under documented incident sign-off if a production query fails an RLS context binding.

## 3. Data Destruction & Erasure Requests

- Tenant data erasure (`PRIVACY_ERASURE`) executes deterministically via PostgreSQL cascading tenant deletions with cryptographic redaction/tombstones in immutable audit logs (`audit_logs`) to preserve security non-repudiation while removing PII.
- Temporary synthesized TTS audio files (`services/orchestrator/main.py` `cleanup_old_audio()`) auto-expire after `86400s` (24 hours) and are stored with HMAC-SHA256 keyed filenames.

## 4. Restoration Drill Verification

- **Local Profile B DR Verification:** Fresh ephemeral Postgres volume (`pgdata_test`) is cleanly initialized from migrations `001..028` via `scripts/migrate.py` plus deterministic seed scripts (`seed-test-tenants.py`, `seed-internal-company.py`) in CI/Docker verification.
- **Pending Cloud Action (Phase E):** Confirm active Supabase Pro/Team PITR retention window and execute an isolated non-production restore drill against Supabase staging before external auditor access.
