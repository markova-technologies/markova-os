# Markova OS — V2 Backlog Quarantine (`P0-CON-003` / `ADR-11`)

The services and workers in this directory were moved out of active V1 production paths during the Markova OS V1 Security Hardening & Architecture Consolidation initiative. They remain preserved in Git history for V2 roadmap implementation once the mandatory security controls below are satisfied.

## Quarantined Modules & Mandatory V2 Re-Entry Security Checklist

| Module | Original Finding(s) | Mandatory Prerequisites Before V2 Re-Activation |
| :--- | :---: | :--- |
| `services/connector-hub` & `workers/connector-worker` | `F-03`, `F-12`, `F-25`, `F-29` | Ban raw PostgreSQL `connectionString` & arbitrary SQL queries; enforce read-only parameterized sync (`SET TRANSACTION READ ONLY`); route all outbound TCP/HTTP through socket-pinned `kernel/security/safe-http.js`; encrypt credentials via `LocalVault`; remove `xlsx@^0.18.5`; replace mocked connector handlers with real OAuth/API integrations; store synced rows in RLS-enforced `connector_records` instead of dynamic `"conn_<id>"` tables. |
| `workers/rpa-agent` | `F-11`, `F-25` | `report_generator.js` shell injection (`execAsync`) was already neutralized (`execFile` + path confinement) prior to quarantine. Before V2 launch, run headless Playwright inside a real network-egress-restricted sandbox with per-tenant job signing. |
| `services/capability-registry` | `F-10`, `F-25` | Replace regex URL validation with `kernel/security/safe-http.js` and register endpoints in `api-gateway` `ROUTE_PERMISSION_MAP`. |
| `services/planner-service` | `F-25` | Replace mocked execution steps with verified real tool/agent orchestration under `agent_tools` RBAC. |
| `services/voice-runtime` | `F-15` | Internal HMAC + tenant filtering was added to `/v1/voice/*` prior to quarantine. V1 voice streaming is served directly by `services/orchestrator` (`/ws/media-stream` & `/ws/fs-stream`). |
| `services/media-server-go` & `services/voice-runtime-go` | `F-20` | Fix Go compilation errors (`runRTPServer`, duplicate `func main()`) and UDP buffer slice race (`buf[:n]` passed to goroutine without copy) if native Go RTP is ever revisited. V1 uses FreeSWITCH `mod_audio_fork` Bidirectional `WSS` (`ADR-09`). |
| `workers/embedding-worker` & `workers/voicemail-worker` | `F-17`, `F-26` | Align with canonical `1536`-d `knowledge_chunks` schema & `FORCE RLS` (`markova_app`). V1 RAG ingestion is served directly by `services/knowledge-service`. |
| `tool-engine/opensandbox_client.js` | `F-25` | Replaced misleading stub; real microVM isolation (Firecracker/gVisor) requires dedicated host runtime in V2. |
