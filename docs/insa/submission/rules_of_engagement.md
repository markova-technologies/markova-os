# Markova OS V1 — Rules of Engagement (INSA Security Assessment)

**Classification:** INSA Submission Dossier (Artifact 12)

## 1. Authorized Assessment Scope

- **Authorized Systems:** Dedicated isolated INSA staging stack (`render.audit.yaml` + isolated Supabase staging project + Vercel preview URLs once provisioned in Phase E) and local reproducible Docker `Profile B` stack (`docker-compose.security-test.yml`).
- **Out of Scope (Strictly Prohibited):**
  - Multi-tenant production customer data or live telephony trunk calls.
  - Third-party SaaS provider infrastructure (Render control plane, Vercel platform infrastructure, Cloudflare core network, Supabase control plane, Twilio/ElevenLabs/Groq SaaS endpoints).
  - Uncontrolled volumetric DoS/DDoS against shared multi-tenant cloud ingress (WAF rate limits may be verified up to documented thresholds only during scheduled testing windows).

## 2. Allowed Testing Activities

1. Authenticated & unauthenticated SAST/DAST scanning against the isolated audit stack.
2. Cross-tenant IDOR, RLS bypass, JWT algorithm confusion, CSRF, WebSocket hijacking, SSRF, and privilege-escalation verification using provided `Tenant A` and `Tenant B` test accounts.
3. Replay and signature-forgery testing against webhook endpoints (`/api/tenant/billing/webhooks/*`, `/api/telephony/*`, `/api/channels/*`) using test payloads.
4. CSP, HTTP security headers, cookie flag (`HttpOnly; Secure; SameSite=Lax`), and source-bundle inspection across `client-dashboard` and `admin-dashboard`.

## 3. Escalation & Emergency Contacts

- Any critical finding or unintended availability impact during cloud staging testing must be reported immediately to the Markova Engineering & Security Lead (`incident_response.md` escalation channel) so audit logs and rollback runbooks can be coordinated.
