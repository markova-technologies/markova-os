# Cryptographic & Key Management Specification

**Reference:** INSA Cryptographic Standards & Guidelines — Markova OS V1 (`feat/markova-os-v1-hardening`)
**Status:** Verified against active V1 implementation (`kernel/identity/secret-vault.js`, `services/orchestrator/crypto.py`, `services/auth-service/jwt-keys.js`, `kernel/identity/service-auth.js`).

---

## 1. Data at Rest

### 1.1 Application-Level Tenant Secret Encryption (`LocalVault` v1 Envelope)
All tenant third-party credentials (AI provider keys, telephony credentials, webhook signing secrets, tool headers, and platform operator TOTP seeds) are encrypted at the application layer before PostgreSQL persistence using a cross-language byte-identical envelope implemented in both Node.js (`kernel/identity/secret-vault.js`) and Python (`services/orchestrator/crypto.py`):

- **Cipher:** `AES-256-GCM` (Authenticated Encryption with Associated Data; 12-byte CSPRNG IV per encryption, 16-byte GCM authentication tag).
- **Per-Tenant Key Derivation:** `HKDF-SHA256(ikm=VAULT_MASTER_KEY, salt="markova-vault-v1", info="tenant:<company_id>", length=32)`. Cryptographically prevents cross-tenant decryption (mismatched `company_id` fails GCM tag verification).
- **Storage Format:** `v1:gcm:<iv_b64>:<tag_b64>:<ciphertext_b64>`.
- **Write-Only API Masking:** All `GET` endpoints return masked suffixes (`••••<last4>`) and reject/ignore masked placeholders on `PATCH`/`PUT` to prevent accidental overwrite.
- **Fail-Closed Startup:** Services refuse to fall back to plaintext storage when `VAULT_MASTER_KEY` (64 hex chars / 256-bit minimum) is unset.

### 1.2 Credentials, Passwords & Session Tokens
- **User & Operator Passwords:** Hashed with `bcrypt` (`cost = 12`) in `services/auth-service/server.js` and `scripts/bootstrap-platform-admin.js`.
- **Refresh Tokens & Invitations:** Stored strictly as `SHA-256` hex digests (`sessions.refresh_token_hash`, `invitations.token_hash` — migration `024_unified_hybrid_identity.sql`), never plaintext. Refresh tokens rotate on every use with family-ID replay theft revocation. In Cloud SaaS mode (`ALLOW_BODY_REFRESH=false`), refresh tokens are issued exclusively in `HttpOnly; Secure; SameSite=Strict` cookies (`__Secure-markova_rt`, `Path=/v1/auth`) paired with explicit `Origin` + `x-markova-csrf: 1` validation (`services/auth-service/server.js`). Access tokens and operator tokens stay in JavaScript memory (`apps/client-dashboard`, `apps/admin-dashboard`), never in `localStorage`.
- **Tenant API Keys (`mk_live_*` / `mk_test_*`):** Stored strictly as `SHA-256` digests (`tenant_api_keys.key_hash`) with explicit least-privilege permission arrays (`tenant_api_keys.permissions`, migration `028_stage3_hardening.sql`).
- **Billing Webhooks (`services/tenant-service/server.js`):** Verified over raw HTTP body bytes (`req.rawBody`) using constant-time `HMAC-SHA256`, a strict `300s` timestamp replay window (`stripe-signature` `t=` or `x-billing-timestamp`), and fail-closed Valkey idempotency (`SET billing_evt:<provider>:<event_id> NX EX 86400`).
- **Synthesized Audio URLs (`services/orchestrator/main.py`):** Cached audio filenames use keyed `HMAC-SHA256` digests (never unkeyed predictable hashes) and expire after 24 hours.

### 1.3 Infrastructure Storage Encryption
- **Cloud SaaS Deployment:** Managed PostgreSQL disk encryption provided by cloud database host (AES-256 volume encryption).
- **Sovereign On-Premise Deployment:** Deployed onto host-level LUKS / dm-crypt AES-256-XTS encrypted volumes managed by the hosting institution.

---

## 2. Data in Transit

- **External Web & API Traffic:** HTTPS / TLS 1.3 enforced at edge reverse proxy (Cloudflare / Nginx / Vercel) with `Strict-Transport-Security`, strict `CSP`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `Permissions-Policy` across both dashboards (`apps/*/vercel.json`), `api-gateway` (`services/api-gateway/src/main.ts`), and `orchestrator` (`services/orchestrator/main.py` `_security_headers`, with `/docs`, `/openapi.json`, `/redoc`, and unauthenticated `/metrics` disabled in production and non-carrier paths protected by `_edge_guard_middleware`).
- **Edge-to-Origin:** Cloudflare Authenticated Origin Pulls (mTLS) between edge and `api-gateway` / `orchestrator` in Cloud SaaS mode.
- **FreeSWITCH / SIP Voice Transport (Option A):** Bidirectional `WSS` (`mod_audio_fork`) over TLS 1.3 with per-call `HMAC-SHA256` authentication and 60-second replay window (`infrastructure/telephony/freeswitch/config/scripts/ai_agent_handler.lua` & `services/orchestrator/main.py:/ws/fs-stream/{call_uuid}`).
- **Internal Service-to-Service Mesh:** All 7 V1 services run on private non-public networking (`internal: true` Docker mesh or Render Private Services) AND enforce fail-closed `HMAC-SHA256` (`x-service-auth` & `x-gateway-sig`) using `SERVICE_AUTH_SECRET` (`>= 32` chars, 60-second replay window, dual-key rotation via `SERVICE_AUTH_SECRET_PREVIOUS`).

---

## 3. JWT & Identity Signing
- **Canonical Access Tokens:** Asymmetric `RS256` (RSA-2048) signed exclusively by `auth-service` (`JWT_PRIVATE_KEY_B64`), verified via RFC 7517 `/.well-known/jwks.json` (`kid`-aware key rotation), `15-minute` TTL, strict audience isolation (`aud: "markova-tenant"` vs `aud: "markova-platform-admin"`).
- **Key Rotation:** Zero-downtime rotation supported for `JWT_PRIVATE_KEY_B64` (multi-`kid` JWKS), `SERVICE_AUTH_SECRET` (`SERVICE_AUTH_SECRET_PREVIOUS`), and legacy ciphertext dual-read in `crypto.py`.
