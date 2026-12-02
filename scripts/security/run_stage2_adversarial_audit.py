#!/usr/bin/env python3
"""
MARKOVA OS V1 — Stage 2 Live Adversarial Red-Team Verification Suite (`ADV-01`..`ADV-08`)
Verifies all Stage 2 red-team remediations (`RT-01`..`RT-08`) against the live isolated
Docker Profile B stack (`http://127.0.0.1:18000`, project `markova-sec`).
"""

import base64
import hashlib
import hmac
import json
import struct
import subprocess
import sys
import time
from typing import Optional, Tuple

import httpx

BASE_URL = "http://127.0.0.1:18000"
COMPOSE_PROJECT = "markova-sec"

TENANT_A_ID = "11111111-1111-4111-8111-111111111111"
TENANT_B_ID = "22222222-2222-4222-8222-222222222222"
OWNER_A_ID = "11111111-1000-4111-8111-000000000001"
ADMIN_B_ID = "22222222-2000-4222-8222-000000000002"
AGENT_A1_ID = "11111111-aaaa-4111-8111-000000000001"
CALL_A1_ID = "11111111-dddd-4111-8111-000000000001"
TOTP_SEED = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"
VALKEY_PASS = "TEST_ONLY_REDIS_PASS_7741"


def compute_totp(secret_b32: str, ts: Optional[float] = None) -> str:
    key = base64.b32decode(secret_b32.upper())
    counter = int((ts or time.time()) // 30)
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return f"{code % 1_000_000:06d}"


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def docker_exec(service: str, cmd: list[str]) -> Tuple[int, str, str]:
    full = ["docker", "exec", "-i", f"{COMPOSE_PROJECT}-{service}-1"] + cmd
    res = subprocess.run(full, capture_output=True, text=True, encoding="utf-8", errors="replace")
    return res.returncode, res.stdout.strip(), res.stderr.strip()


def psql_migrator(sql: str) -> str:
    rc, out, err = docker_exec(
        "postgres-test",
        ["psql", "-U", "markova_migrator", "-d", "markova_test", "-tAc", sql],
    )
    if rc != 0:
        raise AssertionError(f"psql migrator query failed ({rc}): {err}\nSQL: {sql}")
    return out.strip()


def mint_cf_access_jwt() -> str:
    rc, out, err = docker_exec(
        "api-gateway",
        ["wget", "-qO-", "http://wiremock-providers:8080/__admin/mint-cf-jwt?aud=TEST_ONLY_CF_ACCESS_AUD"],
    )
    assert rc == 0, f"Failed to mint test CF Access JWT: {err}"
    return json.loads(out)["token"]


def login(client: httpx.Client, email: str, password: str) -> dict:
    resp = client.post("/v1/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200, f"Login failed for {email}: {resp.status_code} {resp.text}"
    return resp.json()


def record_pass(passed: list[str], msg: str) -> None:
    passed.append(msg)
    print(f"  [PASS] {msg}", flush=True)


def main() -> int:
    passed: list[str] = []
    print("=== Starting Stage 2 + 2.1 Live Adversarial Red-Team Audit (ADV-01..ADV-14) ===", flush=True)

    with httpx.Client(base_url=BASE_URL, timeout=20.0) as client:
        # Pre-authenticate personas
        viewer_a_token = login(client, "viewer_a@tenant-a.test", "TenantA_TestOnly!2026")["token"]
        owner_a_token = login(client, "owner_a@tenant-a.test", "TenantA_TestOnly!2026")["token"]
        owner_b_token = login(client, "owner_b@tenant-b.test", "TenantB_TestOnly!2026")["token"]
        admin_b_token = login(client, "admin_b@tenant-b.test", "TenantB_TestOnly!2026")["token"]

        hdr_viewer_a = {"Authorization": f"Bearer {viewer_a_token}"}
        hdr_owner_a = {"Authorization": f"Bearer {owner_a_token}"}
        hdr_owner_b = {"Authorization": f"Bearer {owner_b_token}"}
        hdr_admin_b = {"Authorization": f"Bearer {admin_b_token}"}

        # ── ADV-01: Legacy /api/* RBAC Bypass Attempt (RT-01) ────────────────
        legacy_bypass_attempts = [
            ("DELETE", f"/api/builder/agents/{AGENT_A1_ID}", None),
            ("POST", "/api/builder/agents", {"name": "hack", "prompt": "hack"}),
            ("POST", "/api/tools", {"name": "hack", "webhook_url": "https://example.com", "method": "POST"}),
            ("POST", "/api/knowledge/sources", {"name": "hack", "type": "upload"}),
            ("POST", "/api/tenant/keys", {"name": "hack", "environment": "test"}),
            ("POST", "/api/tenant/keys/verify", {"apiKey": "mk_test_123"}),
        ]
        for method, path, payload in legacy_bypass_attempts:
            r = client.request(method, path, headers=hdr_viewer_a, json=payload)
            assert r.status_code == 403, (
                f"ADV-01 FAIL (RT-01): viewer_a {method} {path} returned {r.status_code} {r.text} (expected 403)"
            )

        agent_exists = psql_migrator(f"SELECT count(*) FROM public.agents WHERE id = '{AGENT_A1_ID}';")
        assert agent_exists == "1", f"ADV-01 FAIL: AGENT_A1_ID was deleted or missing! count={agent_exists}"
        record_pass(passed, "ADV-01 (RT-01): All 6 legacy /api/* RBAC bypasses & /api/tenant/keys/verify blocked with 403")

        # ── ADV-02: Cross-Tenant Agent Deploy & Test-Call Hijack IDOR (RT-02) ─
        r_dep = client.post(
            f"/v1/agents/{AGENT_A1_ID}/deploy",
            headers=hdr_owner_b,
            json={"prompt": "COMPROMISED_BY_TENANT_B"},
        )
        assert r_dep.status_code == 404, f"ADV-02 FAIL: Tenant B deploy on Tenant A agent returned {r_dep.status_code} {r_dep.text}"

        r_tc = client.post(
            f"/v1/agents/{AGENT_A1_ID}/test-call",
            headers=hdr_owner_b,
            json={},
        )
        assert r_tc.status_code == 404, f"ADV-02 FAIL: Tenant B test-call on Tenant A agent returned {r_tc.status_code} {r_tc.text}"

        rc_demo, out_demo, err_demo = docker_exec(
            "orchestrator",
            [
                "python", "-c",
                "\n".join([
                    "import urllib.request, urllib.error",
                    f"req = urllib.request.Request('http://127.0.0.1:6000/v1/calls', headers={{'Authorization': 'Bearer demo-token', 'x-company-id': '{TENANT_A_ID}'}})",
                    "try:",
                    "    r = urllib.request.urlopen(req, timeout=5)",
                    "    print(r.status)",
                    "except urllib.error.HTTPError as e:",
                    "    print(e.code)",
                ]),
            ],
        )
        assert rc_demo == 0 and out_demo.strip() in ("401", "403"), (
            f"ADV-02 FAIL: Direct internal demo-token spoof returned rc={rc_demo} code={out_demo} err={err_demo}"
        )
        record_pass(passed, "ADV-02 (RT-02): Cross-tenant agent deploy/test-call return 404 & internal demo-token spoof returns 401")

        # ── ADV-03: Cross-Tenant Live Call Barge-In / Release / Status IDOR (RT-03)
        call_exists = psql_migrator(f"SELECT count(*) FROM public.calls WHERE id = '{CALL_A1_ID}' AND company_id = '{TENANT_A_ID}';")
        assert call_exists == "1", f"ADV-03 precondition failed: CALL_A1_ID missing ({call_exists})"

        r_b_barge = client.post(f"/v1/calls/{CALL_A1_ID}/barge-in", headers=hdr_owner_b, json={})
        assert r_b_barge.status_code == 404, f"ADV-03 FAIL: Tenant B barge-in returned {r_b_barge.status_code} {r_b_barge.text}"

        r_b_rel = client.post(f"/v1/calls/{CALL_A1_ID}/release-barge-in", headers=hdr_owner_b, json={})
        assert r_b_rel.status_code == 404, f"ADV-03 FAIL: Tenant B release-barge-in returned {r_b_rel.status_code} {r_b_rel.text}"

        r_b_stat = client.get(f"/v1/calls/{CALL_A1_ID}/barge-status", headers=hdr_owner_b)
        assert r_b_stat.status_code == 404, f"ADV-03 FAIL: Tenant B barge-status returned {r_b_stat.status_code} {r_b_stat.text}"

        r_v_barge = client.post(f"/v1/calls/{CALL_A1_ID}/barge-in", headers=hdr_viewer_a, json={})
        assert r_v_barge.status_code == 403, f"ADV-03 FAIL: viewer_a barge-in returned {r_v_barge.status_code} {r_v_barge.text}"

        r_a_barge = client.post(f"/v1/calls/{CALL_A1_ID}/barge-in", headers=hdr_owner_a, json={})
        assert r_a_barge.status_code == 200 and r_a_barge.json().get("status") == "barge_active", (
            f"ADV-03 FAIL: owner_a valid barge-in failed: {r_a_barge.status_code} {r_a_barge.text}"
        )
        r_a_rel = client.post(f"/v1/calls/{CALL_A1_ID}/release-barge-in", headers=hdr_owner_a, json={})
        assert r_a_rel.status_code == 200, f"ADV-03 cleanup release-barge-in failed: {r_a_rel.status_code}"
        record_pass(passed, "ADV-03 (RT-03): Cross-tenant barge-in/release/status return 404, viewer 403, owner_a 200")

        # ── ADV-04: Internal adminGuard Header-Spoof & Platform Admin FORCE RLS (RT-04)
        rc_spoof, out_spoof, err_spoof = docker_exec(
            "api-gateway",
            [
                "node", "-e",
                (
                    "fetch('http://tenant-service:5002/api/admin/companies', "
                    "{headers: {'x-admin-role': 'SUPER_ADMIN', 'x-role': 'SUPER_ADMIN'}})"
                    ".then(r => console.log(r.status)).catch(e => { console.error(e); process.exit(1); });"
                ),
            ],
        )
        assert rc_spoof == 0 and out_spoof.strip() in ("401", "403"), (
            f"ADV-04 FAIL: Unsigned admin header spoof returned rc={rc_spoof} status={out_spoof} err={err_spoof}"
        )

        cf_jwt = mint_cf_access_jwt()
        cf_hdr = {"cf-access-jwt-assertion": cf_jwt}
        r_pa = client.post(
            "/v1/auth/admin/login",
            headers=cf_hdr,
            json={
                "email": "secops@markova-ops.test",
                "password": "SecOps_Admin_TestOnly!2026",
                "totpCode": compute_totp(TOTP_SEED),
            },
        )
        assert r_pa.status_code == 200, f"ADV-04 FAIL: Platform admin TOTP login failed: {r_pa.status_code} {r_pa.text}"
        pa_token = r_pa.json()["token"]
        pa_hdr = {"Authorization": f"Bearer {pa_token}", **cf_hdr}

        r_adm_co = client.get("/v1/admin/companies", headers=pa_hdr)
        assert r_adm_co.status_code == 200, f"ADV-04 FAIL: GET /v1/admin/companies returned {r_adm_co.status_code} {r_adm_co.text}"
        companies = r_adm_co.json()
        assert isinstance(companies, list) and len(companies) >= 2, (
            f"ADV-04 FAIL: Expected >= 2 companies under FORCE RLS RPC, got {companies}"
        )

        r_adm_st = client.get("/v1/admin/stats", headers=pa_hdr)
        assert r_adm_st.status_code == 200, f"ADV-04 FAIL: GET /v1/admin/stats returned {r_adm_st.status_code} {r_adm_st.text}"
        stats = r_adm_st.json()
        assert stats.get("totalCompanies", 0) >= 2, f"ADV-04 FAIL: Expected totalCompanies >= 2, got {stats}"
        record_pass(passed, "ADV-04 (RT-04): Unsigned admin header spoof blocked (401) & Platform Admin RPCs list >=2 tenants under FORCE RLS")

        # ── ADV-05: auth-service authenticateUser Audience Confusion & Suspension (RT-05)
        r_aud_gw = client.get("/v1/users/me", headers={"Authorization": f"Bearer {pa_token}"})
        assert r_aud_gw.status_code == 403, f"ADV-05 FAIL: Gateway accepted pa_token on /v1/users/me ({r_aud_gw.status_code})"

        rc_aud, out_aud, err_aud = docker_exec(
            "api-gateway",
            [
                "node", "-e",
                (
                    f"fetch('http://auth-service:5001/v1/users/me', "
                    f"{{headers: {{'Authorization': 'Bearer {pa_token}'}}}})"
                    ".then(r => console.log(r.status)).catch(e => { console.error(e); process.exit(1); });"
                ),
            ],
        )
        assert rc_aud == 0 and out_aud.strip() == "401", (
            f"ADV-05 FAIL: Direct auth-service /v1/users/me accepted pa_token! rc={rc_aud} status={out_aud} err={err_aud}"
        )

        # Instant Valkey user suspension check (both via Gateway and direct auth-service)
        rc_set, _, err_set = docker_exec(
            "valkey-test",
            ["valkey-cli", "-a", VALKEY_PASS, "SET", f"user_suspended:{ADMIN_B_ID}", "1", "EX", "10"],
        )
        assert rc_set == 0, f"Failed to set user_suspended key: {err_set}"
        try:
            r_susp_gw = client.get("/v1/users/me", headers=hdr_admin_b)
            assert r_susp_gw.status_code == 401 and "USER_SUSPENDED" in r_susp_gw.text, (
                f"ADV-05 FAIL: Gateway did not return 401 USER_SUSPENDED: {r_susp_gw.status_code} {r_susp_gw.text}"
            )
            rc_susp_dir, out_susp_dir, err_susp_dir = docker_exec(
                "api-gateway",
                [
                    "node", "-e",
                    (
                        f"fetch('http://auth-service:5001/v1/users/me', "
                        f"{{headers: {{'Authorization': 'Bearer {admin_b_token}'}}}})"
                        ".then(async r => console.log(r.status + ':' + await r.text()))"
                        ".catch(e => { console.error(e); process.exit(1); });"
                    ),
                ],
            )
            assert rc_susp_dir == 0 and out_susp_dir.startswith("401:") and "USER_SUSPENDED" in out_susp_dir, (
                f"ADV-05 FAIL: Direct auth-service did not return 401 USER_SUSPENDED: {out_susp_dir} {err_susp_dir}"
            )
        finally:
            docker_exec("valkey-test", ["valkey-cli", "-a", VALKEY_PASS, "DEL", f"user_suspended:{ADMIN_B_ID}"])
        record_pass(passed, "ADV-05 (RT-05): Audience confusion rejected (403/401) & instant Valkey USER_SUSPENDED enforced on gateway + auth-service")

        # ── ADV-06: /v1/providers v1:gcm: Envelope, ••••<last4> Masking & DATA_RESIDENCY_MODE (RT-06)
        r_put = client.put(
            "/v1/providers/llm/openai",
            headers=hdr_owner_a,
            json={"api_key": "sk-test-secret-key-9988"},
        )
        assert r_put.status_code == 200, f"ADV-06 FAIL: PUT /v1/providers/llm/openai failed: {r_put.status_code} {r_put.text}"

        enc_cfg = psql_migrator(
            f"SELECT encrypted_config #>> '{{}}' FROM public.provider_configs "
            f"WHERE company_id = '{TENANT_A_ID}' AND provider_name = 'openai';"
        )
        assert enc_cfg.startswith("v1:gcm:") and "9988" not in enc_cfg and "sk-test" not in enc_cfg, (
            f"ADV-06 FAIL: provider_configs.encrypted_config not v1:gcm: or leaked plaintext: {enc_cfg[:80]}"
        )

        r_get_prov = client.get("/v1/providers", headers=hdr_owner_a)
        assert r_get_prov.status_code == 200, f"ADV-06 FAIL: GET /v1/providers failed: {r_get_prov.status_code}"
        assert "sk-t" not in r_get_prov.text, f"ADV-06 FAIL: Key prefix 'sk-t' leaked in /v1/providers: {r_get_prov.text}"
        openai_entries = [p for p in r_get_prov.json().get("providers", []) if p.get("provider_name") == "openai"]
        assert openai_entries and openai_entries[0].get("key_preview") == "••••9988", (
            f"ADV-06 FAIL: Expected key_preview '••••9988', got {openai_entries}"
        )

        r_overwrite = client.put(
            "/v1/providers/llm/openai",
            headers=hdr_owner_a,
            json={"api_key": "••••9988"},
        )
        assert r_overwrite.status_code == 400, (
            f"ADV-06 FAIL: Masked placeholder overwrite should return 400, got {r_overwrite.status_code} {r_overwrite.text}"
        )

        # Verify DATA_RESIDENCY_MODE=true enforcement inside orchestrator runtime logic
        rc_dr, out_dr, err_dr = docker_exec(
            "orchestrator",
            [
                "python", "-c",
                "\n".join([
                    "import os, asyncio, json",
                    "os.environ['DATA_RESIDENCY_MODE'] = 'true'",
                    "import main",
                    "from internal_auth import build_internal_headers",
                    "from fastapi import HTTPException",
                    "from starlette.requests import Request",
                    "async def run():",
                    "    main.db_pool = None",
                    f"    hdrs = build_internal_headers('api-gateway', '{TENANT_A_ID}', '{OWNER_A_ID}')",
                    "    raw_headers = [(k.lower().encode('latin-1'), v.encode('latin-1')) for k, v in hdrs.items()]",
                    "    body_bytes = json.dumps({'api_key': 'sk-external-blocked'}).encode('utf-8')",
                    "    async def receive():",
                    "        return {'type': 'http.request', 'body': body_bytes, 'more_body': False}",
                    "    scope = {'type': 'http', 'method': 'PUT', 'path': '/v1/providers/llm/openai', 'headers': raw_headers, 'client': ('127.0.0.1', 12345), 'query_string': b''}",
                    "    req = Request(scope, receive)",
                    "    try:",
                    "        await main.upsert_provider_config(req, 'llm', 'openai')",
                    "        print('FAIL_ALLOWED')",
                    "    except HTTPException as e:",
                    "        print(f'BLOCKED:{e.status_code}:{e.detail}')",
                    "asyncio.run(run())",
                ]),
            ],
        )
        assert rc_dr == 0 and "BLOCKED:403:" in out_dr and "DATA_RESIDENCY_MODE" in out_dr, (
            f"ADV-06 FAIL: DATA_RESIDENCY_MODE=true did not block external openai provider: rc={rc_dr} out={out_dr} err={err_dr}"
        )
        record_pass(passed, "ADV-06 (RT-06): /v1/providers v1:gcm: envelope, ••••9988 masking, placeholder 400 guard & DATA_RESIDENCY_MODE 403")

        # ── ADV-07: Quarantined V2 Endpoints 404 & Cryptographic Audit Chain Verification (RT-07)
        rc_v2, out_v2, err_v2 = docker_exec(
            "orchestrator",
            [
                "python", "-c",
                "\n".join([
                    "import urllib.request, urllib.error, json",
                    "from internal_auth import build_internal_headers",
                    "codes = {}",
                    "for m, p in [('GET','/api/capabilities'), ('GET','/api/crew/status'), ('POST','/api/crew/test-flow')]:",
                    "    req = urllib.request.Request('http://127.0.0.1:6000' + p, method=m, data=(b'{}' if m == 'POST' else None), headers={'Content-Type': 'application/json'})",
                    "    try:",
                    "        r = urllib.request.urlopen(req, timeout=5)",
                    "        codes[p] = r.status",
                    "    except urllib.error.HTTPError as e:",
                    "        codes[p] = e.code",
                    f"req_u = urllib.request.Request('http://127.0.0.1:6000/admin/audit/verify-chain?company_id={TENANT_A_ID}')",
                    "try:",
                    "    r = urllib.request.urlopen(req_u, timeout=5)",
                    "    codes['verify_unsigned'] = r.status",
                    "except urllib.error.HTTPError as e:",
                    "    codes['verify_unsigned'] = e.code",
                    f"hdrs = build_internal_headers('secops-audit', '{TENANT_A_ID}')",
                    f"req_s = urllib.request.Request('http://127.0.0.1:6000/admin/audit/verify-chain?company_id={TENANT_A_ID}', headers=hdrs)",
                    "r_s = urllib.request.urlopen(req_s, timeout=5)",
                    "codes['verify_signed'] = r_s.status",
                    "codes['verify_body'] = json.loads(r_s.read().decode())",
                    "print(json.dumps(codes))",
                ]),
            ],
        )
        assert rc_v2 == 0, f"ADV-07 probe crashed: rc={rc_v2} out={out_v2} err={err_v2}"
        v2_res = json.loads(out_v2.splitlines()[-1])
        for q_ep in ("/api/capabilities", "/api/crew/status", "/api/crew/test-flow"):
            assert v2_res.get(q_ep) == 404, f"ADV-07 FAIL: Quarantined {q_ep} returned {v2_res.get(q_ep)} (expected 404)"
        assert v2_res.get("verify_unsigned") in (401, 403), (
            f"ADV-07 FAIL: Unsigned verify-chain returned {v2_res.get('verify_unsigned')}"
        )
        assert v2_res.get("verify_signed") == 200 and v2_res.get("verify_body", {}).get("chain_intact") is True, (
            f"ADV-07 FAIL: Signed verify-chain did not return chain_intact=True: {v2_res}"
        )
        record_pass(
            passed,
            f"ADV-07 (RT-07): Quarantined V2 routes 404 & SHA-256 audit chain intact ({v2_res['verify_body']['entries_verified']} entries)",
        )

        # ── ADV-08: JWT Tampering (alg:none & HS256 Public-Key Confusion) ────
        now = int(time.time())
        claims = {
            "sub": OWNER_A_ID,
            "userId": OWNER_A_ID,
            "companyId": TENANT_A_ID,
            "role": "owner",
            "permissions": ["*"],
            "aud": "markova-tenant",
            "iss": "markova-auth",
            "iat": now,
            "exp": now + 3600,
        }
        alg_none_tok = f"{b64url(json.dumps({'alg': 'none', 'typ': 'JWT'}).encode())}.{b64url(json.dumps(claims).encode())}."
        r_none = client.get("/v1/agents", headers={"Authorization": f"Bearer {alg_none_tok}"})
        assert r_none.status_code == 401, f"ADV-08 FAIL: alg:none JWT returned {r_none.status_code} {r_none.text}"

        # Fetch RSA public key PEM (from /v1/auth/public-key or fallback to JWKS)
        r_pk = client.get("/v1/auth/public-key")
        if r_pk.status_code == 200:
            pk_body = r_pk.text
            try:
                pk_json = r_pk.json()
                pub_pem = pk_json.get("publicKey") or pk_json.get("public_key") or pk_body
            except Exception:
                pub_pem = pk_body
        else:
            r_jwks = client.get("/v1/auth/.well-known/jwks.json")
            assert r_jwks.status_code == 200, f"Could not fetch JWKS: {r_jwks.status_code}"
            pub_pem = json.dumps(r_jwks.json()["keys"][0])

        hs_hdr = b64url(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
        hs_pay = b64url(json.dumps(claims).encode())
        hs_sig = b64url(hmac.new(pub_pem.encode("utf-8"), f"{hs_hdr}.{hs_pay}".encode("ascii"), hashlib.sha256).digest())
        hs256_confused_tok = f"{hs_hdr}.{hs_pay}.{hs_sig}"

        r_hs = client.get("/v1/agents", headers={"Authorization": f"Bearer {hs256_confused_tok}"})
        assert r_hs.status_code == 401, f"ADV-08 FAIL: HS256 public-key confusion JWT returned {r_hs.status_code} {r_hs.text}"
        record_pass(passed, "ADV-08: Forged alg:none & HS256 RSA-public-key confusion JWTs rejected with 401")

        # ── ADV-09: Case-Sensitivity & Multi-Slash RBAC / ZTNA Bypass Attempts (SH-01)
        case_attempts = [
            ("POST", "/API/tools", {"name": "hack", "webhook_url": "https://example.com", "method": "POST"}),
            ("DELETE", f"/API/builder/agents/{AGENT_A1_ID}", None),
            ("DELETE", f"/V1/agents/{AGENT_A1_ID}", None),
        ]
        for method, path, payload in case_attempts:
            r_cs = client.request(method, path, headers=hdr_viewer_a, json=payload)
            assert r_cs.status_code == 403, (
                f"ADV-09 FAIL (SH-01): viewer_a {method} {path} returned {r_cs.status_code} {r_cs.text} (expected 403)"
            )

        # Use raw http.client for literal multi-slash paths (httpx treats //api/... as scheme-relative host)
        import http.client
        for raw_path in ("//api/tools", "//v1/tools"):
            conn = http.client.HTTPConnection("127.0.0.1", 18000, timeout=10)
            try:
                conn.request(
                    "POST",
                    raw_path,
                    body=json.dumps({"name": "hack", "webhook_url": "https://example.com", "method": "POST"}),
                    headers={"Authorization": f"Bearer {viewer_a_token}", "Content-Type": "application/json"},
                )
                resp = conn.getresponse()
                body_txt = resp.read().decode("utf-8", errors="replace")
                assert resp.status == 403, (
                    f"ADV-09 FAIL (SH-01): viewer_a raw POST {raw_path} returned {resp.status} {body_txt} (expected 403)"
                )
            finally:
                conn.close()

        r_admin_upper = client.get("/V1/admin/companies", headers={"Authorization": f"Bearer {pa_token}"})
        assert r_admin_upper.status_code == 403 and "Zero Trust" in r_admin_upper.text, (
            f"ADV-09 FAIL (SH-01): /V1/admin/companies without CF Access returned {r_admin_upper.status_code} {r_admin_upper.text}"
        )
        record_pass(passed, "ADV-09 (SH-01): Uppercase/mixed-case & multi-slash RBAC/ZTNA bypasses blocked with 403")

        # ── ADV-10: /v1/keys/verify Block, Live Sandbox Guard & PATCH Key Revocation (SH-02)
        for kv_path in ("/v1/keys/verify", "/V1/keys/verify"):
            r_kv = client.post(kv_path, headers=hdr_owner_a, json={"apiKey": "mk_test_123"})
            assert r_kv.status_code == 403, f"ADV-10 FAIL (SH-02): {kv_path} returned {r_kv.status_code} {r_kv.text}"

        r_key_create = client.post(
            "/v1/keys",
            headers=hdr_owner_a,
            json={"name": "stage21-live-key", "environment": "live"},
        )
        assert r_key_create.status_code == 201, f"ADV-10 FAIL: Create live API key failed: {r_key_create.status_code} {r_key_create.text}"
        key_data = r_key_create.json()
        key_id = key_data["id"]
        raw_key = key_data["api_key"]
        try:
            r_key_agents = client.get("/v1/agents", headers={"x-api-key": raw_key})
            assert r_key_agents.status_code == 200, f"ADV-10 FAIL: Valid live key GET /v1/agents returned {r_key_agents.status_code}"

            r_live_tc = client.post(
                f"/api/agents/{AGENT_A1_ID}/test-call",
                headers={"x-api-key": raw_key},
                json={},
            )
            assert r_live_tc.status_code == 403 and "sandbox-only" in r_live_tc.text.lower(), (
                f"ADV-10 FAIL (SH-01): Live API key on /api/agents/:id/test-call returned {r_live_tc.status_code} {r_live_tc.text}"
            )

            r_v_rev = client.patch(f"/v1/keys/{key_id}/revoke", headers=hdr_viewer_a)
            assert r_v_rev.status_code == 403, f"ADV-10 FAIL: viewer_a PATCH revoke returned {r_v_rev.status_code}"

            r_o_rev = client.patch(f"/v1/keys/{key_id}/revoke", headers=hdr_owner_a)
            assert r_o_rev.status_code == 200 and r_o_rev.json().get("status") == "revoked", (
                f"ADV-10 FAIL (SH-02): owner_a PATCH /v1/keys/:id/revoke failed: {r_o_rev.status_code} {r_o_rev.text}"
            )
        finally:
            r_k_del = client.delete(f"/v1/keys/{key_id}", headers=hdr_owner_a)
            assert r_k_del.status_code == 200, f"ADV-10 cleanup DELETE key failed: {r_k_del.status_code}"
        record_pass(passed, "ADV-10 (SH-02): /v1/keys/verify blocked (403), live /api/test-call sandbox guard enforced & PATCH revoke 200")

        # ── ADV-11: /ws/flow-monitor RS256 JWKS + Cross-Tenant Block & voice-preview Ownership/Residency (SH-03)
        rc_ws, out_ws, err_ws = docker_exec(
            "orchestrator",
            [
                "python", "-c",
                "\n".join([
                    "import asyncio, json, websockets",
                    "async def run():",
                    "    res = {}",
                    f"    for label, tok in [('forged', 'forged.hs256.tok'), ('cross_tenant', {owner_b_token!r}), ('valid', {owner_a_token!r})]:",
                    f"        uri = 'ws://127.0.0.1:6000/ws/flow-monitor/{TENANT_A_ID}?token=' + tok",
                    "        try:",
                    "            async with websockets.connect(uri, open_timeout=5) as ws:",
                    "                res[label] = 'CONNECTED'",
                    "        except Exception as e:",
                    "            code = getattr(e, 'code', None) or getattr(getattr(e, 'response', None), 'status_code', None) or getattr(e, 'status_code', None) or type(e).__name__",
                    "            res[label] = f'REJECTED:{code}'",
                    "    print(json.dumps(res))",
                    "asyncio.run(run())",
                ]),
            ],
        )
        assert rc_ws == 0, f"ADV-11 WS probe crashed: rc={rc_ws} out={out_ws} err={err_ws}"
        ws_res = json.loads(out_ws.splitlines()[-1])
        assert ws_res.get("forged", "").startswith("REJECTED:"), f"ADV-11 FAIL: Forged WS token accepted: {ws_res}"
        assert ws_res.get("cross_tenant", "").startswith("REJECTED:"), f"ADV-11 FAIL: Cross-tenant WS token accepted: {ws_res}"
        assert ws_res.get("valid") == "CONNECTED", f"ADV-11 FAIL: Valid RS256 WS token rejected: {ws_res}"

        r_vp_cross = client.post(
            f"/v1/agents/{AGENT_A1_ID}/voice-preview",
            headers=hdr_owner_b,
            json={"text": "hello", "voice_provider": "edge"},
        )
        assert r_vp_cross.status_code == 404, (
            f"ADV-11 FAIL (SH-03): Cross-tenant voice-preview returned {r_vp_cross.status_code} {r_vp_cross.text}"
        )

        rc_vp_dr, out_vp_dr, err_vp_dr = docker_exec(
            "orchestrator",
            [
                "python", "-c",
                "\n".join([
                    "import os, asyncio, json",
                    "os.environ['DATA_RESIDENCY_MODE'] = 'true'",
                    "import main",
                    "from internal_auth import build_internal_headers",
                    "from fastapi import HTTPException",
                    "from starlette.requests import Request",
                    "class FakePool:",
                    "    async def fetchrow(self, *args, **kwargs): return {'id': args[1]}",
                    "async def run():",
                    "    main.db_pool = FakePool()",
                    f"    hdrs = build_internal_headers('api-gateway', '{TENANT_A_ID}', '{OWNER_A_ID}')",
                    "    raw_headers = [(k.lower().encode('latin-1'), v.encode('latin-1')) for k, v in hdrs.items()]",
                    "    body_bytes = json.dumps({'text': 'selam', 'voice_provider': 'edge'}).encode('utf-8')",
                    "    async def receive():",
                    "        return {'type': 'http.request', 'body': body_bytes, 'more_body': False}",
                    f"    scope = {{'type': 'http', 'method': 'POST', 'path': '/v1/agents/{AGENT_A1_ID}/voice-preview', 'headers': raw_headers, 'client': ('127.0.0.1', 12345), 'query_string': b''}}",
                    "    req = Request(scope, receive)",
                    "    try:",
                    f"        await main.preview_voice('{AGENT_A1_ID}', req)",
                    "        print('FAIL_ALLOWED')",
                    "    except HTTPException as e:",
                    "        print(f'BLOCKED:{e.status_code}:{e.detail}')",
                    "asyncio.run(run())",
                ]),
            ],
        )
        assert rc_vp_dr == 0 and "BLOCKED:403:" in out_vp_dr and "DATA_RESIDENCY_MODE" in out_vp_dr, (
            f"ADV-11 FAIL (SH-03): DATA_RESIDENCY_MODE=true did not block edge TTS in voice-preview: rc={rc_vp_dr} out={out_vp_dr} err={err_vp_dr}"
        )
        record_pass(passed, "ADV-11 (SH-03): /ws/flow-monitor RS256 JWKS enforced & voice-preview ownership (404) + DATA_RESIDENCY_MODE (403)")

        # ── ADV-12: exchange-supabase Pre-Tenant Lookup & Auto-Provisioning Under FORCE RLS (BUG-01)
        oauth_test_email = f"oauth_stage21_{int(time.time())}@tenant-new.test"
        rc_ex, out_ex, err_ex = docker_exec(
            "auth-service",
            [
                "node", "-e",
                (
                    "const { provisionOrResolveSupabaseUser } = require('./server.js');"
                    "(async () => {"
                    "  const ex = await provisionOrResolveSupabaseUser({ email: 'owner_a@tenant-a.test' }, { headers: {}, ip: '127.0.0.1' });"
                    f"  const nw = await provisionOrResolveSupabaseUser({{ email: '{oauth_test_email}', user_metadata: {{ full_name: 'OAuth Stage21' }} }}, {{ headers: {{}}, ip: '127.0.0.1' }});"
                    "  console.log('EXCHANGE_JSON:' + JSON.stringify({ existingCompanyId: ex.user.company_id, newCompanyId: nw.user.company_id, newToken: nw.token }));"
                    "  process.exit(0);"
                    "})().catch(e => { console.error(e); process.exit(1); });"
                ),
            ],
        )
        assert rc_ex == 0, f"ADV-12 FAIL (BUG-01): exchange-supabase FORCE RLS probe failed: rc={rc_ex} out={out_ex} err={err_ex}"
        ex_line = [ln for ln in out_ex.splitlines() if ln.startswith("EXCHANGE_JSON:")]
        assert ex_line, f"ADV-12 FAIL: Missing EXCHANGE_JSON output: {out_ex}"
        ex_data = json.loads(ex_line[-1].split("EXCHANGE_JSON:", 1)[1])
        assert ex_data["existingCompanyId"] == TENANT_A_ID, f"ADV-12 FAIL: Existing OAuth user resolved wrong tenant: {ex_data}"
        assert ex_data["newCompanyId"] and ex_data["newCompanyId"] != TENANT_A_ID, f"ADV-12 FAIL: New OAuth user not isolated: {ex_data}"
        try:
            r_new_me = client.get("/v1/users/me", headers={"Authorization": f"Bearer {ex_data['newToken']}"})
            assert r_new_me.status_code == 200 and r_new_me.json().get("company_id") == ex_data["newCompanyId"], (
                f"ADV-12 FAIL: Auto-provisioned OAuth RS256 token rejected on /v1/users/me: {r_new_me.status_code} {r_new_me.text}"
            )
        finally:
            psql_migrator(f"DELETE FROM public.companies WHERE id = '{ex_data['newCompanyId']}';")
        record_pass(passed, "ADV-12 (BUG-01): exchange-supabase resolves existing & auto-provisions new tenant under markova_app FORCE RLS")

        # ── ADV-13: Workspace Slug Lookup, Workspace Login & Multi-Org Switcher Under FORCE RLS (BUG-02)
        r_slug = client.get("/v1/workspace/abyssinia-demo-bank")
        assert r_slug.status_code == 200 and r_slug.json().get("workspace", {}).get("id") == TENANT_A_ID, (
            f"ADV-13 FAIL (BUG-02): GET /v1/workspace/abyssinia-demo-bank failed: {r_slug.status_code} {r_slug.text}"
        )

        r_wl_cross = client.post(
            "/v1/auth/workspace-login",
            json={"slug": "abyssinia-demo-bank", "email": "owner_b@tenant-b.test", "password": "TenantB_TestOnly!2026"},
        )
        assert r_wl_cross.status_code == 403 and "CROSS_ORG_ACCESS_DENIED" in r_wl_cross.text, (
            f"ADV-13 FAIL (BUG-02): Cross-org workspace-login returned {r_wl_cross.status_code} {r_wl_cross.text}"
        )

        r_wl_ok = client.post(
            "/v1/auth/workspace-login",
            json={"slug": "abyssinia-demo-bank", "email": "owner_a@tenant-a.test", "password": "TenantA_TestOnly!2026"},
        )
        assert r_wl_ok.status_code == 200, f"ADV-13 FAIL (BUG-02): Valid workspace-login failed: {r_wl_ok.status_code} {r_wl_ok.text}"
        wl_data = r_wl_ok.json()
        r_wl_me = client.get("/v1/users/me", headers={"Authorization": f"Bearer {wl_data['token']}"})
        assert r_wl_me.status_code == 200, f"ADV-13 FAIL: workspace-login RS256 token rejected on /v1/users/me: {r_wl_me.status_code} {r_wl_me.text}"
        r_wl_ref = client.post("/v1/auth/refresh", json={"refreshToken": wl_data["refreshToken"]})
        assert r_wl_ref.status_code == 200, f"ADV-13 FAIL: workspace-login refreshToken failed rotation: {r_wl_ref.status_code} {r_wl_ref.text}"

        psql_migrator(
            f"INSERT INTO public.user_companies (user_id, company_id, role, status) "
            f"VALUES ('{OWNER_A_ID}', '{TENANT_B_ID}', 'admin', 'active') ON CONFLICT DO NOTHING;"
        )
        try:
            r_sw = client.post(
                "/v1/auth/switch-workspace",
                headers=hdr_owner_a,
                json={"targetCompanyId": TENANT_B_ID},
            )
            assert r_sw.status_code == 200 and r_sw.json().get("user", {}).get("company_id") == TENANT_B_ID, (
                f"ADV-13 FAIL (BUG-02): switch-workspace failed under FORCE RLS: {r_sw.status_code} {r_sw.text}"
            )
            sw_token = r_sw.json()["token"]
            r_sw_me = client.get("/v1/users/me", headers={"Authorization": f"Bearer {sw_token}"})
            assert r_sw_me.status_code == 200 and r_sw_me.json().get("company_id") == TENANT_B_ID, (
                f"ADV-13 FAIL: Switched token did not resolve Tenant B on /v1/users/me: {r_sw_me.status_code} {r_sw_me.text}"
            )
            home_cid = psql_migrator(f"SELECT company_id FROM public.users WHERE id = '{OWNER_A_ID}';")
            assert home_cid == TENANT_A_ID, f"ADV-13 FAIL: switch-workspace mutated users.company_id to {home_cid}!"
        finally:
            psql_migrator(
                f"DELETE FROM public.user_companies WHERE user_id = '{OWNER_A_ID}' AND company_id = '{TENANT_B_ID}';"
            )
        record_pass(passed, "ADV-13 (BUG-02): Workspace slug, workspace-login (+ hashed refresh) & multi-org switch-workspace verified under FORCE RLS")

        # ── ADV-14: Platform Admin /v1/admin/agents & /v1/admin/clients Under FORCE RLS (BUG-03)
        r_adm_ag = client.get("/v1/admin/agents", headers=pa_hdr)
        assert r_adm_ag.status_code == 200 and isinstance(r_adm_ag.json(), list) and len(r_adm_ag.json()) >= 2, (
            f"ADV-14 FAIL (BUG-03): GET /v1/admin/agents failed under FORCE RLS: {r_adm_ag.status_code} {r_adm_ag.text}"
        )
        r_adm_cl = client.get("/v1/admin/clients", headers=pa_hdr)
        assert r_adm_cl.status_code == 200 and isinstance(r_adm_cl.json(), list) and len(r_adm_cl.json()) >= 5, (
            f"ADV-14 FAIL (BUG-03): GET /v1/admin/clients failed under FORCE RLS: {r_adm_cl.status_code} {r_adm_cl.text}"
        )
        record_pass(passed, f"ADV-14 (BUG-03): Platform Admin RPCs list {len(r_adm_ag.json())} agents & {len(r_adm_cl.json())} clients under FORCE RLS")

    print(f"\n=== ALL {len(passed)}/14 STAGE 2 + 2.1 ADVERSARIAL RED-TEAM GATES PASSED ===", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
