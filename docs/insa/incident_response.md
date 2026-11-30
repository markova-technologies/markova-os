# Cyber Security Incident Response Runbook

**Reference:** INSA Cyber Security Incident Handling Procedures — Markova OS V1 (`feat/markova-os-v1-hardening`)
**Status:** Aligned with actual V1 infrastructure (`api-gateway`, `auth-service`, `Valkey`, `PostgreSQL FORCE RLS`, `Cloudflare`, `Render` / `Docker Compose`).

---

## 1. Incident Severity & Reporting SLA
- **P0 / Critical (Cross-Tenant Access, Credential Leak, RCE, Unauthorized Admin Login):** Immediate containment (`< 15 min`), CTO notification immediately, regulatory/INSA notification within 24 hours of confirmed breach per Ethiopian cybersecurity incident reporting rules.
- **P1 / High (Brute-Force Spike, DDoS, Data Residency Violation, Service Outage):** Containment within 1 hour; root-cause analysis within 48 hours.

---

## 2. Concrete Containment Playbooks (Verified V1 Controls)

### Playbook 1: Suspected Account Compromise or Stolen JWT
1. **Detect:** Alert on `AUTH_LOCKOUT`, `PLATFORM_ADMIN_LOCKOUT`, or anomalous `401`/`403` bursts in `audit_logs` / `api-gateway` logs.
2. **Contain (`< 50ms` Global Revocation):**
   - Revoke specific session ID (`sid`) or suspend user in Valkey (`SET revoked_sid:<sid> 1 EX 900`, `SET user_suspended:<uid> 1 EX 86400`, `INCR user_pver:<uid>`) — `api-gateway` checks all three via `MGET` on every request.
   - Revoke refresh session family in PostgreSQL (`UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1`).
3. **Eradicate & Rotate:** If a signing or vault secret is suspected compromised, rotate `JWT_PRIVATE_KEY_B64` (multi-`kid` JWKS), `SERVICE_AUTH_SECRET` (via `SERVICE_AUTH_SECRET_PREVIOUS`), or `VAULT_MASTER_KEY` and re-encrypt `provider_configs`.

### Playbook 2: Volumetric DDoS or API Abuse / Denial-of-Wallet
1. **Detect:** Spike in `429 Too Many Requests`, WebSocket connection saturation, or FinOps spend threshold alert.
2. **Contain:**
   - Enable Cloudflare **Under Attack Mode** / WAF rate-limiting rules at edge (`api.markova.tech`).
   - Application gateway enforces per-IP rate limiting (`1000 req / 15 min` default) and distributed Valkey WebSocket concurrency quotas (`services/orchestrator/main.py`).
   - FinOps hard spend cap (`companies.monthly_spend_cap_cents` + `services/orchestrator/finops.py`) automatically halts new paid AI calls once a tenant hits its ceiling.
3. **Recover:** Scale `orchestrator` / `api-gateway` horizontally via Render instance count or Docker Compose replicas (all voice/auth state is externalized in Valkey and PostgreSQL).

### Playbook 3: Data Residency Violation (`DATA_RESIDENCY_MODE=true`)
1. **Detect:** `DATA_RESIDENCY_VIOLATION` event emitted in `orchestrator` logs or outbound firewall block on `mesh_internal`.
2. **Contain:** Request is aborted fail-closed without transmitting audio/text to external providers; inspect tenant `provider_configs` and environment variables immediately.

### Playbook 4: Database Corruption or Ransomware
1. **Contain:** Isolate compromised compute nodes; preserve `public.audit_logs` and forensic container logs.
2. **Recover:** Restore from verified encrypted off-site `pg_dump` / PostgreSQL PITR snapshot over direct port `:5432`, re-verify `pg_roles` (`markova_app` `NOBYPASSRLS`) and `FORCE RLS` catalog checks, then restore traffic.
