# Cloudflare Edge, Zero Trust Access & Origin mTLS Runbook (`markova.tech`)

**Verified DNS State (`2026-12-07`):**
- Nameservers: `nataly.ns.cloudflare.com`, `kenneth.ns.cloudflare.com` (Cloudflare authoritative DNS confirmed).
- Active proxied hostnames: `api.markova.tech`, `app.markova.tech`.

---

## 1. DNS Records (Audit & Production)

| Environment | Subdomain | Target | Proxy Status |
| :--- | :--- | :--- | :---: |
| **Audit** | `audit-api.markova.tech` | `markova-audit-api-gateway.onrender.com` | **Proxied (Orange Cloud)** |
| **Audit** | `audit-orchestrator.markova.tech` | `markova-audit-orchestrator.onrender.com` | **Proxied (Orange Cloud)** *(carrier TLS/WSS)* |
| **Audit** | `audit-app.markova.tech` | Vercel CNAME (`markova-audit-client-dashboard`) | **Proxied** *(or DNS-only per Vercel TLS)* |
| **Audit** | `audit-admin.markova.tech` | Vercel CNAME (`markova-audit-admin-dashboard`) | **Proxied** *(required for Access gate)* |
| **Production** | `admin.markova.tech` | Vercel CNAME (`markova-admin-dashboard`) | **Proxied** *(required for Access gate)* |

---

## 2. SSL/TLS & Authenticated Origin Pulls (mTLS)
1. **SSL/TLS → Overview:** Set encryption mode to **Full (strict)**.
2. **Edge Certificates:** Enable **Always Use HTTPS**, **Minimum TLS Version: 1.2** (TLS 1.3 enabled), and **HTTP Strict Transport Security (HSTS)** (`max-age=31536000; includeSubDomains; preload`).
3. **Origin Server → Authenticated Origin Pulls:** Enable **Authenticated Origin Pulls** on Render custom origin certificates for `markova-*-api-gateway` and `markova-*-orchestrator` so direct `*.onrender.com` requests without Cloudflare client certificates are rejected at TLS handshake.

---

## 3. Cloudflare Zero Trust Access (Operator Gate)
1. Create a Self-Hosted Application in **Zero Trust → Access → Applications**:
   - **Audit Hostnames:** `audit-admin.markova.tech`, `audit-api.markova.tech/v1/admin*`, `audit-api.markova.tech/api/admin*`, `audit-api.markova.tech/v1/auth/admin*`, `audit-api.markova.tech/api/auth/admin*`.
   - **Production Hostnames:** `admin.markova.tech`, `api.markova.tech/v1/admin*`, `api.markova.tech/api/admin*`, `api.markova.tech/v1/auth/admin*`, `api.markova.tech/api/auth/admin*`.
2. **Access Policy:** Allow only named Markova platform operator emails (`@markova.tech`) with **MFA enforced** (`amr` / hardware token or TOTP).
3. Copy the Application Audience Tag (`AUD`) and your Cloudflare Access Team Domain (`<team>.cloudflareaccess.com`) into the Render env group:
   - `CLOUDFLARE_ACCESS_AUD=<Audience Tag>`
   - `CLOUDFLARE_TEAM_DOMAIN=<team>.cloudflareaccess.com`
   - Set `CF_ACCESS_ENFORCED=true` on `api-gateway` (`services/api-gateway/src/cloudflare-access.util.ts` verifies `cf-access-jwt-assertion` using `CLOUDFLARE_TEAM_DOMAIN` and `CLOUDFLARE_ACCESS_AUD`).

---

## 4. Custom WAF & Rate-Limiting Rules (`api` / `audit-api`)
1. **Path Allowlist Rule:** Allow `/v1/*`, `/api/*`, `/health`, `/ws/*`, `/incoming-call`, `/handle-input`, `/stream-response`, `/sip-response`, `/twilio/*`; block/challenge unsolicited scanner probes outside this allowlist.
2. **Edge Auth Rate Limit:** Limit `/v1/auth/*` and `/api/auth/*` to `20 req / min / IP` (reinforcing gateway `express-rate-limit` + `TRUST_PROXY_HOPS=2`).
3. **INSA RoE Exemption:** During scheduled INSA VAPT window, add INSA's static source IPs from `rules_of_engagement.md` to an **IP Access / Skip WAF Challenge** rule (keep application RBAC/RLS/rate controls active unless explicitly coordinated in the RoE).
