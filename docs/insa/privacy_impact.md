# Privacy Impact Assessment & Data Protection Controls

**Reference:** Ethiopian Personal Data Protection Proclamation No. 1321/2024 & INSA Privacy Framework — Markova OS V1 (`feat/markova-os-v1-hardening`)
**Status:** Verified against active V1 endpoints (`services/tenant-service/server.js`, `services/api-gateway/src/app.controller.ts`, `025_activate_force_rls.sql`).

---

## 1. Personal Data Processed
Markova OS processes the following categories of personal data strictly on behalf of each tenant (Data Controller), isolated per `company_id` via PostgreSQL `FORCE ROW LEVEL SECURITY`:

- **Voice Audio & Transcripts:** Inbound/outbound Amharic and English call transcripts (`public.transcripts` linked via `call_id -> public.calls.id`) and optional call recording URLs (`calls.recording_url`, disabled unless explicitly enabled by tenant phone settings).
- **Caller Metadata & CRM:** Caller phone numbers (`calls.caller_number`, `caller_memory`, `crm_contacts`), call timestamps, duration, and status.
- **Tenant User Accounts:** Name, work email, bcrypt-12 password hash, workspace role (`users`, `user_companies`).

---

## 2. Purpose Limitation & Model Training Guarantee
- Customer knowledge bases, transcripts, and audio are processed **solely** to operate the tenant's own AI agents (`consent.shared_model_improvement = false`).
- Semantic response caching (`semantic_response_cache`) is strictly partitioned by `(company_id, agent_id, prompt_version_hash)` (migration `026`) and bypassed for tool/personalized turns to prevent cross-agent or cross-caller PII leakage.

---

## 3. Right to Erasure (Implemented API Control)
Authorized tenant `owner` or `admin` users can execute an immediate, tenant-isolated Right to Erasure request via:

- **Endpoints:** `POST /v1/privacy/delete` (and alias `POST /api/privacy/delete`), proxied by `api-gateway` (`settings:write` RBAC) to `tenant-service` (`POST /api/tenant/privacy/delete`).
- **Scope:** Accepts `caller_phone` and/or `call_id`. Inside a single PostgreSQL RLS-scoped transaction, scrubs `calls.recording_url` to `NULL` and `calls.caller_number` to `'[ERASED]'`, and hard-deletes matching rows in `transcripts`, `caller_memory`, and `crm_contacts`.
- **Audit Evidence:** Persists a tamper-proof `PRIVACY_ERASURE` row in `public.audit_logs` containing only a `SHA-256` hash of the erased subject identifier (never retaining the raw erased phone number in the audit log).

---

## 4. Automated Retention Schedule (Deployment Configuration Note)
- **Implemented Today:** On-demand tenant erasure via `POST /v1/privacy/delete`, ephemeral Valkey TTL expiration (`<= 15m` session cache / `<= 1h` call state), 24-hour generated TTS audio cache cleanup (`services/orchestrator/main.py` `cleanup_old_audio()`), and strict isolation of public marketing inquiries (`POST /api/contact`) into platform-owned `CONTACT_LEAD_COMPANY_ID` (never arbitrary tenant workspaces).
- **Pre-Production Operational Requirement:** Scheduled automated purge jobs (e.g., 30-day recording expiry and 90-day transcript anonymization cron) must be enabled via scheduled job (`pg_cron` or Render Cron Job) in the production environment according to each customer's Data Processing Agreement (DPA).
