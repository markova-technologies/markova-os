# Markova OS V1 — Logging & Monitoring Specification

**Classification:** INSA Submission Dossier (Artifact 10)
**Status:** `[Application Logging Verified; Production SIEM Log Drain Pending Phase E]`

## 1. Application Telemetry & Security Audit Stream

- **Structured Request Logging (`kernel/identity/request-logger.js`):** Every Gateway, Auth, and Tenant service request logs structured JSON (`timestamp`, `level`, `requestId`, `method`, `path`, `status`, `latencyMs`) while stripping `Authorization`, `Cookie`, `X-API-Key`, and `X-Internal-Request` headers.
- **Orchestrator Telemetry (`services/orchestrator/main.py`):** Emits `structlog` JSON events with `company_id`, `call_sid`, and error tracebacks while redacting telephony/LLM provider keys.
- **Immutable Business Audit Ledger (`public.audit_logs`):** Append-only Postgres table protected by `REVOKE UPDATE, DELETE, TRUNCATE` (`025_activate_force_rls.sql`), immutable triggers (`fn_audit_log_immutable`), and chain hashes (`fn_audit_log_chain_hash`). Detailed event taxonomy is defined in [audit_log_schema.md](file:///d:/Projects/Markova%20Projects/Markova%20Ai%20Call%20Center/docs/insa/audit_log_schema.md).

## 2. Health, Readiness & Metrics Endpoints

| Endpoint | Service | Access Control | Behavior |
|---|---|---|---|
| `GET /health` | API Gateway, Auth, Tenant, Orchestrator | Internal/Platform Health Probe | Returns minimal `{status}` without internal topology, secret counts, or DB connection strings (`A3`). |
| `GET /health/detailed` | Orchestrator | `X-Internal-Request` HMAC required; `404` if unauthorized (`ADV-07`, `ADV-17`) | Hidden from unauthenticated external callers. |
| `GET /metrics` | Orchestrator | Production default `404` when `PROMETHEUS_SCRAPE_SECRET` unset; constant-time bearer auth when set (`ADV-17`) | Prevents unauthenticated Prometheus metric enumeration. |
| `GET /docs`, `/redoc`, `/openapi.json` | Orchestrator, API Gateway | Disabled (`404`) by default unless `ENABLE_PUBLIC_DOCS=true` (Gateway) or non-production (`A3`) | Eliminates public API surface discovery in production. |

## 3. Production Alerting & SIEM Integration

- **Lockout & Brute-Force Alerts:** Auth service logs `AUTH_LOCKOUT` and `PLATFORM_ADMIN_LOCKOUT` events when `(email, ip)` exceeds 5 failures / 15m or per-email exceeds 20 failures / 15m (`A5`).
- **Pending Cloud Action (Phase E):** Configure Render Log Stream forwarding to SIEM/long-term archive and alert webhooks before external audit start.
