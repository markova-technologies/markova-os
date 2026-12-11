# Audit Logging Schema, Integrity & Retention Policy

**Reference:** INSA Information Systems Audit Logging Requirements — Markova OS V1 (`feat/markova-os-v1-insa-stage3`)
**Status:** Verified against `public.audit_logs`, `025_activate_force_rls.sql`, `028_stage3_hardening.sql`, `kernel/identity/request-logger.js`, `services/tenant-service/server.js`, and `services/orchestrator/main.py`.

---

## 1. Dual Audit Architecture

### 1.1 Application & Security Audit Ledger (`public.audit_logs` in PostgreSQL)
Security-critical mutations are persisted to `public.audit_logs` with tenant scoping (`company_id`), actor (`user_id`), event action (`action`), target (`entity_type`, `entity_id`), structured JSON payload (`new_value`), and UTC timestamp (`created_at`, **ISO-8601**).

Tracked security events include:
- Authentication & MFA: `COMPANY_REGISTERED`, `USER_LOGIN`, `AUTH_LOCKOUT`, `PLATFORM_ADMIN_LOGIN`, `PLATFORM_ADMIN_LOCKOUT`, `IMPERSONATE_CODE_ISSUED`, `IMPERSONATE_SESSION_REDEEMED`.
- Access & Role Changes: `USER_INVITED`, `INVITATION_ACCEPTED`, `ROLE_CHANGED`, `USER_DEACTIVATED`, `SESSION_REVOKED`.
- Tool & AI Governance: `TOOL_UNAUTHORIZED_ATTEMPT`, `TOOL_RBAC_DENIED`, `TOOL_SSRF_BLOCKED`, `TOOL_EXECUTED`, `TOOL_PROPOSED`, `TOOL_PENDING_APPROVAL`, `DATA_RESIDENCY_VIOLATION`.
- Privacy, Billing & Secrets: `PRIVACY_ERASURE` (stores SHA-256 subject hash, never raw erased PII), `KNOWLEDGE_SOURCE_CREATED`, `BILLING_WEBHOOK_PROCESSED` (Valkey `NX` idempotency + HMAC timestamp verification), `CONTACT_LEAD_SUBMITTED` (`CONTACT_LEAD_COMPANY_ID` scoped).
- Telemetry & Metrics Access: Orchestrator `/metrics` returns `404` when `PROMETHEUS_SCRAPE_SECRET` is unset in production (`A3`) and enforces `hmac.compare_digest` bearer verification when configured; `/health/detailed` returns `404` without valid internal HMAC signature.

### 1.2 Database-Enforced Immutability (Append-Only)
- Migration `025_activate_force_rls.sql` explicitly revokes destructive privileges from the runtime application role:
  ```sql
  REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_logs FROM markova_app;
  GRANT SELECT, INSERT ON public.audit_logs TO markova_app;
  ```
- Existing PostgreSQL triggers (`prevent_audit_log_deletion`, `fn_audit_log_immutable`, `fn_audit_log_chain_hash`) are hardened with pinned `SET search_path = public, pg_temp` (`025_activate_force_rls.sql`) to prevent modification or deletion even by privileged sessions.

### 1.3 Structured Service Telemetry Logs
- Python services (`orchestrator`, `knowledge-service`) emit structured JSON via `structlog` (`ISO-8601` UTC timestamps, severity level, event name, `company_id`, `call_sid`, `trace_id`).
- Node services (`api-gateway`, `auth-service`, `tenant-service`, `agent-builder`, `tool-engine`) emit structured JSON via `kernel/identity/request-logger.js` with `x-request-id` correlation and secret/header redaction.

---

## 2. Log Retention & Off-Host Archival

| Deployment Profile | Active Operational Storage | Long-Term Archive Requirement |
| :--- | :--- | :--- |
| **Current V1 Base Stack** | PostgreSQL `public.audit_logs` + container stdout JSON streams | Requires enabling platform log drain + weekly encrypted `pg_dump` archival to immutable object storage (e.g., S3/R2 Object Lock or on-prem MinIO WORM) prior to formal INSA production sign-off. |
| **Regulated On-Premise Deployment** | PostgreSQL `audit_logs` + host SIEM forwarder (syslog / OpenSearch / Wazuh) | 90 days hot SIEM + 5 years WORM archive configured on customer/domestic infrastructure. |

> **Audit Transparency Note:** Elasticsearch/OpenSearch and S3 Object Lock are **deployment-time infrastructure integrations**, not bundled containers inside the default V1 application stack. They must be provisioned in the target Staging/Production environment before claiming 5-year WORM SIEM retention during an INSA audit.
