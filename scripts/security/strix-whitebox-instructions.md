# MARKOVA OS V1 — Strix White-Box / Source-Assisted Security Instructions

Audit ONLY the active V1 production services and shared libraries (`services/api-gateway`, `services/auth-service`, `services/tenant-service`, `services/agent-builder`, `services/tool-engine`, `services/knowledge-service`, `services/orchestrator`, `kernel/`, `infrastructure/migrations/`, `infrastructure/telephony/freeswitch/`, `apps/client-dashboard`, `apps/admin-dashboard`). Ignore `_quarantine/v2-backlog/` and `ai call center/` (non-production R&D playground).

Focus strictly on these 14 high-priority vulnerability classes:
1. **Authentication & JWT Algorithm/Audience Confusion:** Verify `RS256` JWKS enforcement, `aud` checks (`markova-tenant-api` vs `markova-platform-admin`), and rejection of `alg:none` or `HS256` public-key confusion across `auth-service`, `api-gateway`, and `kernel/identity/tenant-guard.js`.
2. **Broken Access Control & Privilege Escalation:** Verify `ROUTE_PERMISSION_MAP` default-deny behavior in `api-gateway`, strict separation of `platform_admins` vs tenant `users.role`, and blocking of `'superadmin'` / `'platform_admin'` role assignment.
3. **Multi-Tenant SQL / RLS Isolation Gaps:** Inspect every `pool.query`, `client.query`, and `asyncpg` query across all 6 DB services to ensure `TenantDb` (1-RTT CTE) or `tenant_connection` (`set_config('app.current_tenant', ..., true)`) or one of the 4 `SECURITY DEFINER` RPCs is used.
4. **SQL Injection:** Check for any string interpolation, unparameterized identifiers, or unsafe `ORDER BY`/`LIMIT` fragments in PostgreSQL queries.
5. **SSRF, DNS Rebinding & Redirect Bypasses:** Inspect `kernel/security/safe-http.js`, `services/tool-engine/server.js`, and `services/tenant-service/server.js` for socket IP pinning, `maxRedirects: 0`, IPv4/hex-IPv6/CGNAT/metadata blocks, and response caps.
6. **OS Command Injection:** Search for `child_process.exec`, `subprocess(..., shell=True)`, `os.system`, and FreeSWITCH Lua `io.popen` / `os.execute`.
7. **Secrets & Container Hygiene:** Check `.dockerignore`, Dockerfiles (non-root `USER`), masked secret GET responses (`••••`), and zero hardcoded fallback secrets (`SERVICE_AUTH_SECRET`, `TELEPHONY_WEBHOOK_SECRET`, `VAULT_MASTER_KEY`, `demo-token`, `mk_live_c3d4`).
8. **Insecure Deserialization & Prototype Pollution:** Check `JSON.parse`, dynamic object merges, and Python deserializers.
9. **Cryptographic Flaws:** Verify `v1:gcm:` AES-256-GCM IV uniqueness, HKDF per-tenant derivation, constant-time HMAC (`timingSafeEqual` / `hmac.compare_digest`), and SHA-256 refresh-token family rotation.
10. **API Security Weaknesses:** Check mass assignment, body-parser mismatches (`/v1/keys/verify`), and unauthenticated endpoints.
11. **Indirect Prompt Injection & Agent Tool RBAC:** Verify `services/orchestrator` never injects RAG/tool payloads as `role: "system"`, wraps RAG in `<untrusted_knowledge_context>`, and enforces `INNER JOIN agent_tools` on every tool call.
12. **File Upload, Path Traversal & Document Parser DoS:** Inspect `services/knowledge-service/parsers.py` and `main.py` for magic-byte validation, zip-bomb/page/cell bounds, and null-byte stripping.
13. **WebSocket Authorization & Concurrency Exhaustion:** Inspect `/ws/media-stream`, `/ws/fs-stream`, and `/ws/agent-test` for fail-closed HMAC/JWT validation and distributed Valkey quotas.
14. **Business-Logic Flaws:** Check invite takeover protections (`/v1/auth/accept-invite`), post-logout/suspension `<50ms` Valkey revocation, campaign `FOR UPDATE SKIP LOCKED` transaction boundaries, and FinOps spend-cap bypasses.
