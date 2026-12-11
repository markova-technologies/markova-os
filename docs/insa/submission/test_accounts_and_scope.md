# Markova OS V1 — Test Accounts & In-Scope Assessment Targets

**Classification:** INSA Submission Dossier (Artifact 11)
**Status:** `[Profile B Docker Seed Accounts Active; Staging Cloud Provisioning Pending Phase E]`

## 1. Non-Production Security Verification Accounts (Docker Profile B)

All accounts below exist strictly for isolated Docker `Profile B` testing (`scripts/security/seed-test-tenants.py` and `seed-internal-company.py`) and **never** exist in production:

| Account | Tenant (`company_id`) | Role | Purpose |
|---|---|---|---|
| `owner_a@tenant-a.test` | `00000000-0000-4000-8000-000000000001` (Abyssinia Demo Bank) | `owner` | Cross-tenant isolation source, owner RBAC & API key scope tests |
| `agent_a@tenant-a.test` | `00000000-0000-4000-8000-000000000001` | `agent` | Least-privilege RBAC denial verification (`SEC-TC-10`, `ADV-03`) |
| `owner_b@tenant-b.test` | `00000000-0000-4000-8000-000000000002` (Zemen Insurance) | `owner` | Cross-tenant isolation victim, JWKS & refresh-theft tests (`SEC-TC-15`) |
| Internal Contact Company | `00000000-0000-4000-8000-000000000099` (`Markova Sales & Lead Intake`) | Internal System Tenant | Target tenant for unauthenticated `/api/contact` lead inserts (`A6`) |

## 2. Dedicated Cloud Staging Assessment Scope (Pending Phase E Provisioning)

Once Phase E cloud provisioning is approved and completed, dedicated non-production INSA staging accounts & endpoints will replace placeholders below:

| Target Component | Target URL / Identifier | Auth Mechanism | Status |
|---|---|---|---|
| Client Web Portal (Staging) | Dedicated staging preview / `app-staging` (Vercel) | Email/Password + `markova_rt` HttpOnly Cookie | `[Pending Phase E]` |
| API Gateway (Staging) | Render Staging Audit Stack (`render.audit.yaml`) | RS256 Bearer JWT / Scoped `mk_live_` API Key | `[Pending Phase E]` |
| Admin Dashboard | `admin.markova.tech` (Vercel + Cloudflare Access) | Cloudflare Access ZTNA + Platform Admin RS256 | `[Pending Phase E — DNS NXDOMAIN currently]` |

> **Security Rule:** Passwords and API secrets for INSA assessor accounts are NEVER committed to Git or Markdown; they will be delivered out-of-band during Phase E handoff.
