# Markova OS V1 — Architecture Overview

## 1. System Boundary & Microservices

Markova OS V1 is a modular, multi-tenant AI voice and workflow platform built on a Hexagonal (Ports & Adapters) backend and two static React SPAs.

| Component | Runtime / Framework | Publicly Exposed? | Responsibility |
| :--- | :--- | :---: | :--- |
| **Client Dashboard** (`apps/client-dashboard`) | React 18 + Vite 6 | Yes (`app` / `audit-app`) | Tenant self-service studio, CRM, knowledge base, keys, calls, billing. |
| **Admin Dashboard** (`apps/admin-dashboard`) | React 18 + Vite 7 | Yes behind CF Access (`admin` / `audit-admin`) | Platform operator console (tenant management, audited impersonation). |
| **API Gateway** (`services/api-gateway`) | Node.js 20 / NestJS 11 | Yes (`api` / `audit-api`) | Edge termination, RS256 JWKS verification, Valkey revocation, default-deny RBAC, WebSocket upgrade allowlist, HMAC context signing. |
| **Voice Orchestrator** (`services/orchestrator`) | Python 3.11 / FastAPI | Carrier edge (`orchestrator`) | Telephony webhooks (Twilio HMAC-SHA1, FreeSWITCH `mod_audio_fork` `WSS` HMAC-SHA256), real-time STT/LLM/TTS pipeline, FinOps spend caps, outbound campaigns. |
| **Auth Service** (`services/auth-service`) | Node.js 20 / Express | **Private Mesh Only** (`pserv`) | RS256 keypair + JWKS signing, Supabase upstream OAuth exchange, `bcrypt`-12 auth, rotating SHA-256 refresh cookies, TOTP MFA, lockout. |
| **Tenant Service** (`services/tenant-service`) | Node.js 20 / Express | **Private Mesh Only** (`pserv`) | Company settings, scoped API key issuance/verification, billing webhooks, privacy erasure (`/privacy/delete`), public contact intake. |
| **Agent Builder** (`services/agent-builder`) | Node.js 20 / Express | **Private Mesh Only** (`pserv`) | AI agent CRUD and workflow configuration under `FORCE RLS`. |
| **Tool Engine** (`services/tool-engine`) | Node.js 20 / Express | **Private Mesh Only** (`pserv`) | Outbound customer webhook execution sandbox (`safe-http.js` SSRF guard, per-agent `agent_tools` RBAC). |
| **Knowledge Service** (`services/knowledge-service`) | Python 3.11 / FastAPI | **Private Mesh Only** (`pserv`) | Magic-byte verified document parsing (`PDF`/`DOCX`/`XLSX`), prompt-fence chunk sanitization, 1536-d `pgvector` HNSW + Amharic hybrid RAG. |
| **PostgreSQL 17 + pgvector + Valkey** | Managed PostgreSQL + Valkey/Redis | **Private Only** | Multi-tenant state (`FORCE RLS` via non-superuser `markova_app`), SHA-256 hash-chained `audit_logs`, sub-50ms session revocation & throttling. |

---

## 2. Out-of-Scope Assets (Excluded from V1 Production & INSA Audit)
- `ai call center/` (`markova-ai-backend-us` single-tenant R&D voice playground — runs separately, shares zero database/secrets/keys with V1).
- `_quarantine/v2-backlog/` (disabled/removed legacy POC routers including `media_stream.py`).

---

## 3. Component Topology

```mermaid
flowchart TB
    Browser["Tenant Browser / Admin Browser"] -->|"HTTPS TLS 1.3 + CSP"| Vercel["Vercel Static SPAs<br/>(client-dashboard / admin-dashboard)"]
    Vercel -->|"HTTPS / WSS"| CF["Cloudflare Edge (SSL Full Strict + WAF + CF Access)"]
    Carriers["SIP / FreeSWITCH / Twilio"] -->|"WSS / HTTPS + HMAC"| CF
    CF -->|"mTLS (Target)"| GW["api-gateway :8000<br/>RS256 JWKS + Default-Deny RBAC + HMAC Signer"]
    CF -->|"mTLS (Target) Carrier Webhooks"| ORCH["orchestrator :10000<br/>Edge Guard + FinOps + Voice Pipeline"]

    subgraph PrivateMesh["Private Internal Mesh (Zero Public URLs)"]
        AUTH["auth-service :5001"]
        TENANT["tenant-service :5002"]
        BUILDER["agent-builder :5003"]
        TOOL["tool-engine :5004 (SSRF Sandbox)"]
        KNOW["knowledge-service :5006 (Hybrid RAG)"]
    end

    GW -->|"x-service-auth + x-gateway-sig"| PrivateMesh
    GW -->|"x-service-auth + x-gateway-sig + WS Upgrade"| ORCH
    ORCH -->|"Signed Internal Requests"| TOOL
    ORCH -->|"Signed Internal Requests"| KNOW
    PrivateMesh -->|"Transaction Pooler :6432 (markova_app NOBYPASSRLS)"| PG[("PostgreSQL 17 + FORCE RLS")]
    ORCH -->|"markova_app + transaction-local RLS"| PG
    GW -->|"requirepass"| VALKEY[("Valkey / Redis")]
    AUTH --> VALKEY
    TENANT --> VALKEY
    ORCH --> VALKEY
```
