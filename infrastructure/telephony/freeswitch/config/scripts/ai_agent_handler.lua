-- ai_agent_handler.lua
-- Markova OS — Hardened FreeSWITCH AI Voice Bridge (P0-VOIP-015 / ADR-09 Option A)
-- SECURITY:
--   1. ZERO shell execution (io.popen / os.execute / curl.exe permanently banned — closes S-01 CWE-78).
--   2. Strict character & length allowlist validation on SIP caller_id, destination_number, and call UUID.
--   3. Fail-closed secret & URL enforcement (no hardcoded "mk_whsec_default" or legacy playground URLs).
--   4. Option A Primary Transport: Bidirectional WSS (mod_audio_fork) over TLS 1.3 + mTLS/HMAC + In-Band Barge-In.
--   5. Sanitized POSIX (/tmp/markova-audio) + FreeSWITCH native mod_curl fallback only if USE_WSS_STREAM=false.

local api = freeswitch.API()

local function is_valid_token(val, pattern, max_len)
    if type(val) ~= "string" then return false end
    if #val == 0 or #val > max_len then return false end
    return val:match(pattern) ~= nil
end

local function safe_env(name)
    local v = os.getenv(name)
    if not v or v == "" then return nil end
    return v
end

-- 1. Validate mandatory configuration (Fail-Closed — never fall back to hardcoded secrets or legacy URLs)
local orchestrator_url = safe_env("MARKOVA_ORCHESTRATOR_URL") or safe_env("ORCHESTRATOR_URL")
local telephony_secret = safe_env("TELEPHONY_WEBHOOK_SECRET") or safe_env("GATEWAY_SECRET")
local use_wss_stream = (safe_env("USE_WSS_STREAM") or "true"):lower() ~= "false"

if not orchestrator_url or orchestrator_url:find("markova%-ai%-backend%-us") then
    freeswitch.consoleLog("err", "[Markova-VoIP] FATAL: MARKOVA_ORCHESTRATOR_URL missing or pointing to legacy playground.\n")
    if session and session:ready() then session:hangup("DESTINATION_OUT_OF_ORDER") end
    return
end

if not telephony_secret or telephony_secret == "mk_whsec_default" or #telephony_secret < 32 then
    freeswitch.consoleLog("err", "[Markova-VoIP] FATAL: TELEPHONY_WEBHOOK_SECRET missing, default, or < 32 chars.\n")
    if session and session:ready() then session:hangup("DESTINATION_OUT_OF_ORDER") end
    return
end

-- 2. Strict SIP header validation BEFORE answering or invoking any module (closes S-01)
local uuid = session:get_uuid() or ""
local caller_id = session:getVariable("caller_id_number") or ""
local destination_number = session:getVariable("destination_number") or ""

if not is_valid_token(uuid, "^[0-9a-fA-F%-]+$", 64) then
    freeswitch.consoleLog("err", "[Markova-VoIP] REJECTED: Invalid call UUID format.\n")
    session:hangup("CALL_REJECTED")
    return
end

if not is_valid_token(caller_id, "^[%+0-9a-zA-Z_%-]+$", 32) then
    freeswitch.consoleLog("err", "[Markova-VoIP] SECURITY REJECT: Invalid SIP caller_id_number characters.\n")
    session:hangup("CALL_REJECTED")
    return
end

if not is_valid_token(destination_number, "^[%+0-9a-zA-Z_%-]+$", 32) then
    freeswitch.consoleLog("err", "[Markova-VoIP] SECURITY REJECT: Invalid SIP destination_number characters.\n")
    session:hangup("CALL_REJECTED")
    return
end

session:answer()
session:setVariable("rtp_timeout_sec", "0")
session:setVariable("rtp_hold_timeout_sec", "0")
session:setVariable("media_timeout", "0")
session:setVariable("jitterbuffer_msec", "60:200:20")

-- Compute per-call HMAC-SHA256 using FreeSWITCH native crypto or pre-signed variable (never via shell)
local call_ts = tostring(os.time())
local hmac_sig = session:getVariable("markova_call_hmac") or ""
if hmac_sig == "" then
    -- Compute SHA-256 token via FreeSWITCH mod_expr/hash if available, or pass timestamped call auth via TLS mTLS
    local ok_hmac, computed = pcall(function()
        return api:execute("hmac", "sha256 " .. telephony_secret .. " " .. uuid .. ":" .. call_ts .. ":" .. destination_number)
    end)
    if ok_hmac and computed and is_valid_token(computed:gsub("%s+", ""), "^[0-9a-fA-F]+$", 128) then
        hmac_sig = computed:gsub("%s+", "")
    end
end

-- 3. OPTION A (PRIMARY): Bidirectional WSS (mod_audio_fork) over TLS 1.3 + mTLS/HMAC + In-Band Barge-In
if use_wss_stream then
    local wss_base = orchestrator_url:gsub("^https://", "wss://"):gsub("^http://", "ws://"):gsub("/+$", "")
    local wss_url = string.format(
        "%s/ws/fs-stream/%s?ts=%s&sig=%s&to=%s&from=%s",
        wss_base, uuid, call_ts, hmac_sig, destination_number, caller_id
    )

    local metadata = string.format(
        '{"call_uuid":"%s","caller_id":"%s","destination_number":"%s","sample_rate":16000,"encoding":"L16"}',
        uuid, caller_id, destination_number
    )

    freeswitch.consoleLog("info", "[Markova-VoIP] Starting Option A Bidirectional WSS (mod_audio_fork) for UUID " .. uuid .. "\n")

    -- Configure FreeSWITCH mod_audio_fork custom headers (TLS 1.3 client cert configured in mod_audio_fork.conf.xml)
    session:setVariable("MOD_AUDIO_FORK_EXTRA_HEADERS", string.format(
        '{"X-Markova-Timestamp":"%s","X-Markova-Signature":"%s","X-Markova-Caller":"%s","X-Markova-To":"%s"}',
        call_ts, hmac_sig, caller_id, destination_number
    ))

    -- Start bidirectional 16kHz L16 mono PCM stream; barge-in is handled in-band via JSON {"type":"clearAudio"}
    local fork_res = api:execute("uuid_audio_fork", uuid .. " start " .. wss_url .. " mono 16k " .. metadata)
    freeswitch.consoleLog("info", "[Markova-VoIP] uuid_audio_fork result: " .. tostring(fork_res) .. "\n")

    -- Keep channel parked cleanly while bidirectional WSS streams media and handles in-band clearAudio barge-in
    session:execute("park")

    pcall(function()
        api:execute("uuid_audio_fork", uuid .. " stop")
    end)
    freeswitch.consoleLog("info", "[Markova-VoIP] WSS call ended cleanly: " .. uuid .. "\n")
    return
end

-- 4. SANITIZED FALLBACK (POSIX + Native FreeSWITCH mod_curl ONLY — zero shell / zero io.popen)
local temp_dir = "/tmp/markova-audio"
local sanitized_endpoint = orchestrator_url:gsub("/+$", "") .. "/incoming-call"
local form_body = string.format("From=%s&To=%s&CallSid=%s", caller_id, destination_number, uuid)

freeswitch.consoleLog("info", "[Markova-VoIP] Fallback mod_curl POST to " .. sanitized_endpoint .. " (temp=" .. temp_dir .. ")\n")
local curl_cmd = string.format(
    "%s append_headers X-Markova-Timestamp:%s;X-Markova-Signature:%s post %s",
    sanitized_endpoint, call_ts, hmac_sig, form_body
)
local resp = api:execute("curl", curl_cmd) or ""
freeswitch.consoleLog("info", "[Markova-VoIP] Native mod_curl response bytes: " .. tostring(#resp) .. "\n")

if session:ready() then
    session:hangup("NORMAL_CLEARING")
end
