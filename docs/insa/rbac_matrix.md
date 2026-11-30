# Identity & Role-Based Access Control (RBAC) Matrix

**Reference:** INSA Identity & Access Management Guidelines — Markova OS V1 (`feat/markova-os-v1-hardening`)
**Status:** Verified against `services/auth-service/server.js`, `services/api-gateway/src/auth.middleware.ts`, `kernel/identity/tenant-guard.js`, and migrations `024`–`025`.

---

## 1. Plane Separation (Zero Shared Privilege Escalation)

| Identity Plane | Backing Table | JWT Audience (`aud`) | MFA Requirement | Perimeter Gate |
| :--- | :--- | :--- | :--- | :--- |
| **Tenant Users** | `public.users` + `public.user_companies` | `markova-tenant` (`RS256`, `15m`) | Optional / Upstream OAuth | `api-gateway` JWT + Valkey revocation + `ROUTE_PERMISSION_MAP` |
| **Platform Operators** | `public.platform_admins` (isolated) | `markova-platform-admin` (`RS256`, `15m`) | **Mandatory RFC 6238 TOTP** (`totp.util.js`) | **Cloudflare Access `RS256` JWKS** (`cloudflare-access.util.ts`) + `aud` check |

- Tenant users **cannot** hold `'superadmin'` or `'platform_admin'` roles—blocked in application validation (`ALLOWED_TENANT_ROLES`) AND enforced at database level by PostgreSQL constraint `chk_users_allowed_tenant_role` (`024_unified_hybrid_identity.sql`).
- Cross-origin tenant impersonation requires an authenticated `platform_admin` session, issues a **60-second single-use Valkey redemption code** (`POST /v1/auth/impersonation/redeem`), and writes an immutable `audit_logs` record.

---

## 2. Tenant Roles & Permissions

| Role | Scope | Permitted Actions | Explicitly Prohibited |
| :--- | :--- | :--- | :--- |
| `owner` | Tenant (`company_id`) | Full tenant administration, billing, user/role management, API keys, privacy erasure (`POST /v1/privacy/delete`) | Platform admin endpoints, cross-tenant data |
| `admin` | Tenant (`company_id`) | Agents, RAG knowledge, webhook tools, team management, calls, CRM, privacy erasure | Platform admin endpoints, cross-tenant data |
| `manager` / `supervisor` | Tenant (`company_id`) | Call center supervision, barge-in, campaigns, CRM, analytics | API keys, billing mutations, role elevation |
| `developer` | Tenant (`company_id`) | API keys, webhooks, tools, agent configuration | Billing, user role escalation, privacy erasure |
| `agent` / `analyst` | Tenant (`company_id`) | Call handling, CRM read/write, analytics read | Agent deletion, settings/billing/keys |
| `viewer` | Tenant (`company_id`) | Read-only dashboards, call logs, analytics | Any write/delete/execute mutation, raw secrets |

---

## 3. Defense-in-Depth Enforcement Layers

1. **API Gateway Default-Deny RBAC (`services/api-gateway/src/auth.middleware.ts`):** Strips untrusted client `x-company-id`/`x-role` headers, verifies `RS256` JWKS signature, checks Valkey `MGET revoked_sid:{sid} user_suspended:{uid} user_pver:{uid}` (`<50ms` revocation), and enforces explicit `ROUTE_PERMISSION_MAP` (unmapped `/v1/*` paths fail closed `403`).
2. **Authentication Brute-Force & Password Policy (`services/auth-service/server.js`):**
   - **Password Complexity:** 12–128 characters requiring uppercase, lowercase, digit, and special character (common passwords rejected); hashed with `bcrypt` cost 12.
   - **Account Lockout:** 5 failed attempts within 15 minutes per `(email, IP)` lock login for 15 minutes (`HTTP 429` + `Retry-After: 900` + `AUTH_LOCKOUT` audit event), applied uniformly to prevent email enumeration.
3. **PostgreSQL Kernel Isolation (`025_activate_force_rls.sql`):** All 6 DB-connected services connect as non-superuser `markova_app` (`NOSUPERUSER NOBYPASSRLS`) under `ENABLE + FORCE ROW LEVEL SECURITY` using transaction-local `set_config('app.current_tenant', ..., true)`.
4. **Per-Agent Tool Authorization (`services/orchestrator/adapters/tool_adapter.py`):** Voice agents may invoke ONLY webhook tools explicitly bound to that `agent_id` in `agent_tools`.
