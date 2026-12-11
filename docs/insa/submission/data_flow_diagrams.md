# Markova OS V1 — Data Flow Diagrams (DFD) & Trust Boundaries

Data Classifications used below:
- **`[RESTRICTED]`**: Credentials, API keys, TOTP seeds, signing keys, plaintext tokens.
- **`[CONFIDENTIAL]`**: Tenant PII (caller numbers, transcripts, CRM leads), KB chunks, financial/billing rows.
- **`[INTERNAL]`**: Telemetry metrics, non-sensitive config IDs, audit metadata.

---

## DFD 1 — Hybrid Authentication & HttpOnly Cookie Refresh

```mermaid
flowchart LR
    U["Tenant Browser<br/>(In-Memory Access JWT)"] -->|"1. Email/OAuth Login (HTTPS) [RESTRICTED]"| SB["Supabase Auth<br/>(us-east-2)"]
    SB -->|"2. ES256/RS256 Access JWT"| U
    U -->|"3. POST /v1/auth/exchange-supabase (HTTPS)"| GW["Trust Boundary: api-gateway<br/>(Strip spoofed headers)"]
    GW -->|"4. Private Mesh Proxy (origin + ip)"| AUTH["auth-service<br/>(Verify Supabase JWKS)"]
    AUTH -->|"5. auth_lookup_user_by_email() /<br/>runWithTenantContext() [CONFIDENTIAL]"| PG[("PostgreSQL<br/>markova_app FORCE RLS")]
    AUTH -->|"6. Mint 15m RS256 JWT +<br/>HttpOnly __Secure-markova_rt Cookie [RESTRICTED]"| U
    U -->|"7. On 401: POST /v1/auth/refresh<br/>Cookie + Origin + x-markova-csrf: 1"| GW
    GW --> AUTH
    AUTH -->|"8. Atomic Single-Use Rotation<br/>& Family Theft Check"| PG
```

---

## DFD 2 — Inbound Telephony Call (`FreeSWITCH WSS` & `Twilio`)

```mermaid
flowchart LR
    C["Carrier / FreeSWITCH SBC"] -->|"1. HTTPS / WSS + HMAC-SHA256 (60s window)<br/>or X-Twilio-Signature [CONFIDENTIAL]"| ORCH["Trust Boundary: orchestrator<br/>(Edge Guard + Sig Check)"]
    ORCH -->|"2. telephony_resolve_inbound_did() [INTERNAL]"| PG[("PostgreSQL<br/>markova_app FORCE RLS")]
    ORCH -->|"3. FinOps Spend Check & WS Slot"| VALKEY[("Valkey")]
    ORCH -->|"4. Decrypt Tenant AI Key v1:gcm: (HKDF) [RESTRICTED]"| ORCH
    ORCH -->|"5. Voice Audio / Prompt (Blocked if DATA_RESIDENCY_MODE=true & external)"| AI["Configured STT/LLM/TTS Adapter"]
    ORCH -->|"6. Signed Internal Request (HMAC) [CONFIDENTIAL]"| KNOW["knowledge-service<br/>(HNSW + simple tsvector)"]
    ORCH -->|"7. Signed Internal Request (HMAC) +<br/>Per-Agent agent_tools Check"| TOOL["tool-engine<br/>(safe-http SSRF Guard)"]
```

---

## DFD 3 — Knowledge Document Upload & Hybrid RAG Ingestion

```mermaid
flowchart LR
    U["Authorized Tenant Admin"] -->|"1. Multipart Upload + RS256 JWT [CONFIDENTIAL]"| GW["Trust Boundary: api-gateway<br/>(RBAC: knowledge:create)"]
    GW -->|"2. x-gateway-sig (60s) + x-company-id"| KNOW["knowledge-service"]
    KNOW -->|"3. Extension + Magic-Byte + Zip-Bomb Check<br/>+ Prompt-Fence Sanitization"| KNOW
    KNOW -->|"4. Embedding Request (Platform Key Only)"| EMB["Embedding Model"]
    KNOW -->|"5. INSERT under set_config('app.current_tenant', cid, true)"| PG[("PostgreSQL knowledge_chunks<br/>FORCE RLS")]
```

---

## DFD 4 — Outbound Campaign Dialing & Platform Operator Impersonation

```mermaid
flowchart LR
    OP["Platform Operator"] -->|"1. CF Access JWT + Password + 6-digit TOTP<br/>(In-Memory aud=markova-platform-admin) [RESTRICTED]"| GW["Trust Boundary: api-gateway<br/>(CF Access JWKS Verification)"]
    GW --> AUTH["auth-service (platform_admins table)"]
    OP -->|"2. POST /v1/auth/admin/impersonate (+ 10-char audit reason)"| AUTH
    AUTH -->|"3. 60s Single-Use Token in Valkey + audit_logs"| VALKEY[("Valkey")]
    OP -->|"4. Fragment #code= -> Client Origin Redeem (GETDEL)"| GW

    CAMP["Authorized Tenant"] -->|"A. POST /v1/campaigns (agents:update)"| GW
    GW -->|"B. Signed Context + Ownership Check (agent_id, phone_id)"| ORCH["orchestrator/campaigns.py"]
    ORCH -->|"C. dialer_list_running_campaigns() +<br/>FOR UPDATE SKIP LOCKED under FORCE RLS [CONFIDENTIAL]"| PG[("PostgreSQL")]
```
