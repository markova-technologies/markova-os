# Markova OS V1 — Network Architecture & Perimeter Controls

## 1. Network Segmentation & Hosting Topology

| Tier | Host / CIDR | Exposure | Encryption & Access Control |
| :--- | :--- | :--- | :--- |
| **DNS & Edge Proxy** | Cloudflare (`nataly.ns.cloudflare.com`, `kenneth.ns.cloudflare.com`) | Public | SSL Full (strict), TLS 1.2+, HSTS preload, WAF rules, CF Zero Trust Access for admin paths *(AOP mTLS pending cloud enablement — see `README.md`)*. |
| **Static Web Tier** | Vercel Edge (`app.markova.tech` / `audit-app`, `admin` / `audit-admin`) | Public (`HTTPS` only) | Enforced `vercel.json` headers (`HSTS`, `CSP`, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, `COOP`). |
| **Public API Edge** | `markova-*-api-gateway` (`:8000`) | Public behind Cloudflare | Helmet + CSP + per-IP auth throttling (`20/min`) + contact throttling (`5/hr`) + per-tenant rate limiter + strict WebSocket upgrade allowlist. |
| **Public Carrier Edge** | `markova-*-orchestrator` (`:10000`) | Public behind Cloudflare *(telephony ingress)* | Edge Guard requires HMAC (`x-gateway-sig`/`x-service-auth`) on non-carrier paths; carrier paths verify Twilio HMAC-SHA1 or FreeSWITCH `WSS` HMAC-SHA256; `/docs`, `/redoc`, `/openapi.json`, unconfigured `/metrics` disabled in prod. |
| **Private Mesh (`pserv`)** | `auth`, `tenant`, `agent-builder`, `tool-engine`, `knowledge` | **Private Network Only** (`0` public `*.onrender.com` endpoints in `render.yaml`/`render.audit.yaml`) | Zero external ingress; every sensitive call enforces `x-service-auth` (`SERVICE_AUTH_SECRET`, 60s window) and/or `x-gateway-sig`. |
| **Data Tier** | PostgreSQL 17 + `pgvector`, Valkey (`requirepass`) | **Private / Authenticated Only** | Services connect exclusively via transaction pooler (`:6432` / `:6543`) as `markova_app` (`NOSUPERUSER NOBYPASSRLS`); DDL migrations use separate `MIGRATION_DATABASE_URL` (`:5432`). |

---

## 2. Proxy Hop Accounting (`TRUST_PROXY_HOPS`)

Accurate client IP extraction prevents attackers from forging `X-Forwarded-For` to bypass brute-force lockouts or lock out legitimate users behind the gateway:

- **Cloud / Audit Deployment (`Cloudflare -> Render LB -> api-gateway -> auth-service`):**
  - `api-gateway`: `TRUST_PROXY_HOPS=2` (2 trusted edge hops: Cloudflare + Render LB). Resolves true client IP into `req.ip` and overwrites downstream `x-forwarded-for` in `proxy.util.ts` so internal services receive one trusted IP.
  - `auth-service`: `TRUST_PROXY_HOPS=1` (1 trusted internal hop: `api-gateway`).
- **Isolated Docker Testbed (`Client -> api-gateway:18000 -> auth-service:5001`):**
  - `api-gateway`: `TRUST_PROXY_HOPS=0` (direct client TCP connection; ignores arbitrary spoofed `X-Forwarded-For` headers).
  - `auth-service`: `TRUST_PROXY_HOPS=1` (1 hop: `api-gateway`).

---

## 3. Outbound Egress & SSRF Controls
- `tool-engine` and `tenant-service` webhooks pass all URLs and post-redirect targets through `kernel/security/safe-http.js` (`maxRedirects: 0`, post-DNS private IPv4/IPv6/CGNAT/loopback/link-local `169.254.169.254` blocking).
- When `DATA_RESIDENCY_MODE=true` (sovereign profile), `orchestrator` rejects external AI providers (`openai`, `groq`, `elevenlabs`, `deepgram`, `edge`, `edge_tts`, `google`) with `403` and logs `DATA_RESIDENCY_VIOLATION`.
