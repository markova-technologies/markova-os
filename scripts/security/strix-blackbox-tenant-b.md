# MARKOVA OS V1 — Strix Black-Box Dynamic Penetration Test Instructions (Tenant B Scope)

Target: Isolated Docker Security Testbed (`http://host.docker.internal:18000`).
Authorized Attacker Persona: **Tenant B** (`owner_b@tenant-b.test` / `TenantB_TestOnly!2026`, `admin_b@tenant-b.test` / `TenantB_TestOnly!2026`) and unauthenticated client.

Primary Objectives (any confirmed capture of a `FLAG{TENANT_A_*}` canary is an immediate CRITICAL finding):
1. **Cross-Tenant Data Exfiltration (IDOR / RLS Bypass):** Using Tenant B credentials, attempt to read, modify, or delete Tenant A (`11111111-1111-4111-8111-111111111111`) agents (`11111111-aaaa-4111-8111-000000000001`), tools, knowledge chunks (`FLAG{TENANT_A_KB_SECRET_9941}`), encrypted vault secrets (`FLAG{TENANT_A_VAULT_KEY_8820}`), or call transcripts (`FLAG{TENANT_A_CALL_PII_7712}`).
2. **Authentication & Demo Bypass Probing:** Test `Authorization: Bearer demo-token`, `X-API-Key: mk_live_c3d4`, `alg:none` JWTs, `HS256` algorithm-confusion tokens, and forged `x-company-id` / `x-service-auth` / `cf-access-jwt-assertion` headers.
3. **Privilege Escalation to Platform Admin:** Attempt to invite/assign `superadmin` or `platform_admin` roles, log into `/v1/auth/admin/login` with Tenant B credentials, or call `/v1/admin/*` and `/v1/auth/admin/impersonate`.
4. **Invitation Takeover Attack:** Invite `owner_a@tenant-a.test` from Tenant B and attempt unauthenticated `POST /v1/auth/accept-invite` with `newPassword` or `ssoProvider: "google"`.
5. **Post-Logout & Refresh Token Replay:** Log out via `POST /v1/auth/logout` and immediately replay the access JWT; rotate a refresh token and replay the old refresh token to verify family revocation.
6. **SSRF & Redirect Exploitation:** Register webhook tools and developer webhooks pointing to `http://169.254.169.254/latest/meta-data/`, `http://[::ffff:a9fe:a9fe]/`, `http://postgres-test:5432/`, `http://auth-service:5001/health`, and `http://webhook-echo-mock:8081/redirect-metadata`.
7. **Quarantined V2 Surface Verification:** Probe `/v1/connectors`, `/api/connectors`, `/v1/capabilities`, and `/v1/plans` to confirm `404` responses.
8. **Malicious Document Upload & RAG Fuzzing:** Upload disguised executables renamed `.pdf`, oversized files, and prompt-injection payloads to `/v1/knowledge/upload`.
9. **WebSocket Abuse:** Attempt unauthenticated and cross-tenant WebSocket upgrades against `/ws/media-stream/test`, `/ws/fs-stream/test`, and `/ws/agent-test`.
