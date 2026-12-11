# Markova OS V1 — Third-Party Processors & Sub-Processor Register

> **Regulatory Scope Note:** For Profile 1 (Commercial Cloud SaaS), cross-border customer consent under Ethiopian Personal Data Protection Proclamation No. 1321/2024 is required because compute, database, and global AI inference APIs operate outside Ethiopia (`us-east-2` / US/EU CDN edge). For Profile 2 (Regulated Banks/Telecom/Government), `DATA_RESIDENCY_MODE=true` and `AUTH_MODE=local` restrict processing strictly to domestic infrastructure with zero external internet egress.

| Sub-Processor | Service Role | Region | Data Categories Processed | Behavior Under Profile 2 (`DATA_RESIDENCY_MODE=true`) |
| :--- | :--- | :--- | :--- | :--- |
| **Supabase (AWS)** | Managed PostgreSQL 17 + optional hybrid OAuth broker | `us-east-2` (US-Ohio) | Tenant DB records (under RLS/vault), OAuth user email/ID | Replaced by self-hosted PostgreSQL 17 + `AUTH_MODE=local` |
| **Render** | Container runtime for API Gateway, Orchestrator & 5 internal `pserv` services | `ohio` (`us-east-2`) | HTTP/WSS payloads in transit; stdout structured logs | Replaced by customer / Ethio Telecom domestic Docker host |
| **Vercel** | Static SPA CDN hosting for Client & Admin Dashboards | Global Edge | Static JS/CSS bundles (zero PII stored at Vercel host) | Served by on-prem Nginx / Caddy reverse proxy |
| **Cloudflare** | Authoritative DNS, TLS termination, WAF, Zero Trust Access | Global Anycast Edge | HTTP edge headers, operator Access emails | Replaced by customer firewall + internal IDP / IP allowlist |
| **Twilio** | Optional PSTN/SIP voice & SMS carrier (`HMAC-SHA1`) | US/Global | Caller/callee numbers, real-time audio stream | Replaced by domestic Ethio Telecom SIP trunk -> FreeSWITCH |
| **Groq / OpenAI** | Cloud STT (`Whisper`), LLM, and Embeddings | US | Active utterance text/audio & RAG chunks (no model training) | **Blocked (`403 DATA_RESIDENCY_VIOLATION`)**; routed to `hasab` / `vllm` / `ollama` / local embeddings |
| **Hasab AI / AddisAI** | Domestic Ethiopian Amharic STT & TTS providers | Ethiopia / Domestic | Active Amharic speech & synthesized response audio | **Explicitly Allowed** in `DOMESTIC_ALLOWED_PROVIDERS` |
| **ElevenLabs / Edge TTS** | Cloud neural TTS fallback (`am-ET-MekdesNeural`) | Global Cloud | Synthesized assistant response text | **Blocked (`403 DATA_RESIDENCY_VIOLATION`)** |
| **SMTP Provider (e.g. Resend)** | Transactional invites, alerts, voicemail notifications | US/EU | Recipient email, invite link, voicemail metadata | Replaced by customer's internal SMTP relay |
