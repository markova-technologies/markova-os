# Markova OS V1 — Asset Inventory & Software Bill of Materials (SBOM)

**Classification:** INSA Submission Dossier (Artifact 07)
**Branch:** `feat/markova-os-v1-insa-stage3`
**Status:** `[Local Assets & SBOMs Present — Post-Linux-Lockfile Regen in Phase B1]`

## 1. Software Services Inventory

| Asset ID | Service / App | Runtime / Framework | Repository Path | Target Hosting (Phase E) | Exposure |
|---|---|---|---|---|---|
| AST-01 | Client Dashboard | React 18 / Vite 6 (`@markova/client-dashboard`) | `apps/client-dashboard` | Vercel (`app.markova.tech`) | Public Web (CSP + HSTS enforced) |
| AST-02 | Admin Dashboard | React 18 / Vite 6 (`@markova/admin-dashboard`) | `apps/admin-dashboard` | Vercel (`admin.markova.tech`) | Cloudflare Access ZTNA gated |
| AST-03 | API Gateway | Node.js 24 / NestJS (`@markova/api-gateway`) | `services/api-gateway` | Render Web Service (`api.markova.tech`) | Cloudflare WAF -> Render |
| AST-04 | Auth Service | Node.js 24 / Express (`@markova/auth-service`) | `services/auth-service` | Render Private Service | Internal only (`X-Internal-Request` HMAC) |
| AST-05 | Tenant Service | Node.js 24 / Express (`@markova/tenant-service`) | `services/tenant-service` | Render Private Service | Internal only (`X-Internal-Request` HMAC) |
| AST-06 | Voice Orchestrator | Python 3.12 / FastAPI (`services/orchestrator`) | `services/orchestrator` | Render Private/Web Service | Internal HMAC + Telephony Webhooks (HMAC) |
| AST-07 | Shared Security Kernel | Node.js (`@markova/security`) | `kernel/security` | Workspace package | Shared library across Node services |
| AST-08 | Postgres Database | PostgreSQL 16 (Supabase / Local PG) | `infrastructure/migrations/` | Supabase Managed Postgres | Private / TLS + RLS + FORCE RLS |
| AST-09 | Ephemeral Cache & Lock Store | Valkey 8 / Redis-compatible | `docker-compose.security-test.yml` | Render Key-Value (Managed) | Private VPC (`markova-internal`) |

## 2. CycloneDX 1.5 SBOM Artifacts

All SBOMs are stored under `artifacts/sbom/` in CycloneDX JSON format:

| Artifact Path | Scope | Generator | Current Status |
|---|---|---|---|
| `artifacts/sbom/client-dashboard.cdx.json` | Client Dashboard production dependency tree (`131` components) | `@cyclonedx/cyclonedx-npm` | Verified & Regenerated (Stage 3 Phase B1) |
| `artifacts/sbom/node-workspaces.cdx.json` | API Gateway, Auth Service, Tenant Service, Tool Engine, Agent Builder (`476` components) | `@cyclonedx/cyclonedx-npm` | Verified & Regenerated (Stage 3 Phase B1) |
| `artifacts/sbom/python-services.cdx.json` | Voice Orchestrator & Knowledge Service Python dependencies (`39` components) | `cyclonedx-py` | Verified Present (`39` components) |

## 3. Infrastructure & Domain Assets

- **Primary DNS & WAF:** `markova.tech` (Cloudflare authoritative nameservers verified via DNS check: `nataly.ns.cloudflare.com`, `kenneth.ns.cloudflare.com`).
- **Active Proxied Hostnames:** `api.markova.tech`, `app.markova.tech`.
- **Pending Hostname Provisioning (Phase E):** `admin.markova.tech` (Cloudflare DNS + Zero Trust Access application required before admin external access).
- **Quarantined Legacy Code:** `_quarantine/v2-backlog/orchestrator/media_stream.py` (decommissioned POC router moved out of runtime in Stage 3 `A1.1`).
