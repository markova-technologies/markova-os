# Data Residency & Deployment Modes Specification

**Reference:** Information Network Security Administration (INSA) & Ethiopian Personal Data Protection Proclamation No. 1321/2024
**Status:** Factual alignment of Cloud SaaS vs. Sovereign On-Premise deployment modes in Markova OS V1.

---

## 1. Two Supported Deployment Topologies (Important Audit Distinction)

Markova OS V1 uses a Hexagonal Port/Adapter architecture (`services/orchestrator/core/ports/`) supporting **two distinct deployment profiles**. Auditors and customers must evaluate the exact profile matching their contract and regulatory scope:

| Dimension | Profile 1: Commercial Cloud SaaS *(Current Dev/SaaS Hosting)* | Profile 2: Sovereign / Regulated On-Premise *(Banks, Telecom, Gov)* |
| :--- | :--- | :--- |
| **Compute & Database Region** | Render `Ohio` (`us-east-2`) + Supabase PostgreSQL `us-east-2` | Customer / Ethio Telecom Cloud / Domestic Ethiopian Data Center (`docker-compose.yml` + `docker-compose.prod.yml`) |
| **Identity Mode** | `AUTH_MODE=hybrid` (Supabase OAuth broker -> Markova `RS256` JWT) | `AUTH_MODE=local` (**zero Supabase dependency**; native `bcrypt` + TOTP -> identical Markova `RS256` JWT) |
| **AI Voice & LLM Providers** | Cloud providers (`Groq` / `OpenAI` / `ElevenLabs` / `Edge TTS`) | `DATA_RESIDENCY_MODE=true` — Domestic / Local adapters (`Hasab AI` STT, `AddisAI` TTS, local `vLLM` / Ollama LLM, local embeddings) |
| **Telephony Ingress** | FreeSWITCH VPS / Twilio SIP (`WSS` TLS 1.3 + HMAC) | Domestic Ethio Telecom SIP Trunk -> On-Prem FreeSWITCH (`mod_audio_fork` `WSS` over private LAN/VPN) |
| **Cross-Border PII Flow** | Present (requires customer cross-border data processing consent) | **Zero external internet egress** (`mesh_internal` `internal: true` network) |

---

## 2. Technical Controls Enforcing Sovereign Mode (`DATA_RESIDENCY_MODE=true`)

1. **Provider Enforcement (`services/orchestrator/main.py` & `core/ports/`):** When `DATA_RESIDENCY_MODE=true`, external US/EU AI endpoints are blocked from selection; voice STT/TTS/LLM routes through configured domestic/local adapter endpoints and logs `DATA_RESIDENCY_VIOLATION` if a disallowed external provider is requested.
2. **Air-Gapped Identity (`AUTH_MODE=local`):** `auth-service` and `api-gateway` operate completely offline with local PostgreSQL + Valkey and local `RS256` JWKS—zero outbound calls to Supabase or Cloudflare Access JWKS required.
3. **Zero External Outbound Egress (`docker-compose.prod.yml`):** Internal containers bind exclusively to `mesh_internal` (`internal: true`) with zero host-exposed database/cache ports (`ports: !reset []`). Only `api-gateway` binds `127.0.0.1:8000` behind the hosting organization's TLS reverse proxy.

---

## 3. Compliance Prerequisite Before Regulated Financial/Telecom Go-Live
For INSA clearance covering Ethiopian banks, government agencies, or regulated Ethio Telecom enterprise deployments, Markova OS **must** be deployed under **Profile 2 (Sovereign / Domestic Hosting)** with `AUTH_MODE=local` and `DATA_RESIDENCY_MODE=true` on domestic infrastructure rather than US-hosted cloud SaaS instances.
