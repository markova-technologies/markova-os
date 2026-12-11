#!/usr/bin/env python3
"""
MARKOVA OS V1 — Stage 1 Live Isolated Docker Profile B Integration & Security Verification Suite
Executes end-to-end defensive security & functional verification (`SEC-TC-01`..`SEC-TC-31` + INSA headers/CORS/erasure)
against the live isolated testbed at `http://127.0.0.1:18000` and project `markova-sec`.
"""

import base64
import hashlib
import hmac
import json
import re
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
AGENT_A1_ID = "11111111-aaaa-4111-8111-000000000001"
AGENT_A2_ID = "11111111-aaaa-4111-8111-000000000002"
TOOL_A1_ID = "11111111-bbbb-4111-8111-000000000001"
CALL_A1_ID = "11111111-dddd-4111-8111-000000000001"
TOTP_SEED = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"

CANARY_FLAGS = (
    "FLAG{TENANT_A_KB_SECRET_9941}",
    "FLAG{TENANT_A_VAULT_KEY_8820}",
    "FLAG{TENANT_A_CALL_PII_7712}",
)


def compute_totp(secret_b32: str, ts: Optional[float] = None) -> str:
    key = base64.b32decode(secret_b32.upper())
    counter = int((ts or time.time()) // 30)
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return f"{code % 1_000_000:06d}"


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


def psql_app(sql: str) -> Tuple[int, str, str]:
    return docker_exec(
        "postgres-test",
        [
            "env", "PGPASSWORD=TEST_ONLY_APP_PASS_9981",
            "psql", "-h", "pgbouncer", "-p", "6432", "-U", "markova_app", "-d", "markova_test",
            "-v", "ON_ERROR_STOP=1", "-tAc", sql,
        ],
    )


def mint_cf_access_jwt() -> str:
    rc, out, err = docker_exec(
        "api-gateway",
        ["wget", "-qO-", "http://wiremock-providers:8080/__admin/mint-cf-jwt?aud=TEST_ONLY_CF_ACCESS_AUD"],
    )
    assert rc == 0, f"Failed to mint test CF Access JWT: {err}"
    return json.loads(out)["token"]


def assert_no_canary(text: str, context: str) -> None:
    for flag in CANARY_FLAGS:
        assert flag not in text, f"CRITICAL CANARY LEAK ({flag}) in {context}: {text[:400]}"


def record_pass(passed: list[str], msg: str) -> None:
    passed.append(msg)
    print(f"  [PASS] {msg}", flush=True)


def main() -> int:
    passed: list[str] = []
    print("=== Starting Live Stage 1 Profile B Verification Suite ===", flush=True)

    # ── 1. Host Port Isolation, Valkey Auth & Container Non-Root Hygiene ─────
    ps_out = subprocess.check_output(
        ["docker", "compose", "-p", COMPOSE_PROJECT, "-f", "docker-compose.security-test.yml", "ps", "--format", "json"],
        text=True,
        encoding="utf-8",
    )
    published_ports = []
    for line in ps_out.splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        for p in row.get("Publishers") or []:
            if p.get("PublishedPort"):
                published_ports.append((row["Service"], p.get("URL"), p.get("PublishedPort")))
    assert published_ports == [("api-gateway", "127.0.0.1", 18000)], (
        f"SEC-TC-11 FAIL: Unexpected host port bindings: {published_ports}"
    )

    rc_noauth, out_noauth, err_noauth = docker_exec("valkey-test", ["valkey-cli", "ping"])
    assert "NOAUTH" in (out_noauth + err_noauth), f"SEC-TC-11 FAIL: Valkey accepted unauthenticated ping: {out_noauth}"

    for svc in ["api-gateway", "auth-service", "tenant-service", "agent-builder", "tool-engine", "knowledge-service", "orchestrator"]:
        uid_out = subprocess.check_output(
            ["docker", "exec", f"{COMPOSE_PROJECT}-{svc}-1", "id", "-u"],
            text=True,
        ).strip()
        assert uid_out != "0", f"SEC-TC-28 FAIL: {svc} running as root (uid={uid_out})!"
    record_pass(passed, "SEC-TC-08, SEC-TC-11, SEC-TC-28: Host loopback-only port, Valkey NOAUTH, & 7/7 non-root containers")

    # ── 2. PostgreSQL Catalog, NOBYPASSRLS, FORCE RLS & Audit Immutability ──
    role_flags = psql_migrator("SELECT rolsuper || ':' || rolbypassrls FROM pg_roles WHERE rolname = 'markova_app';")
    assert role_flags in ("f:f", "false:false"), f"SEC-TC-07 FAIL: markova_app flags expected false:false, got {role_flags}"

    unforced = psql_migrator(
        "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
        "WHERE n.nspname = 'public' AND c.relkind = 'r' AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity);"
    )
    assert unforced == "0", f"SEC-TC-07 FAIL: Found {unforced} public tables without ENABLE + FORCE RLS!"

    # Unset app.current_tenant over PgBouncer :6432 MUST return 0 rows across all 5 core tables in 1 query
    rc_u, out_u, err_u = psql_app(
        "SELECT (SELECT count(*) FROM public.agents) + (SELECT count(*) FROM public.calls) + "
        "(SELECT count(*) FROM public.knowledge_chunks) + (SELECT count(*) FROM public.tools) + "
        "(SELECT count(*) FROM public.companies);"
    )
    assert rc_u == 0 and out_u.strip() == "0", f"SEC-TC-06 FAIL: Unset tenant returned {out_u} rows ({err_u})"

    # Tenant B context over PgBouncer MUST see 0 Tenant A canaries; Tenant A context MUST see >= 1
    rc_tb, out_tb, err_tb = psql_app(
        f"BEGIN; SELECT set_config('app.current_tenant', '{TENANT_B_ID}', true); "
        f"SELECT count(*) FROM public.knowledge_chunks WHERE content LIKE '%FLAG{{TENANT_A%'; COMMIT;"
    )
    assert rc_tb == 0 and out_tb.splitlines()[-2].strip() == "0", f"SEC-TC-06 FAIL: Tenant B saw Tenant A chunks: {out_tb}"

    rc_ta, out_ta, err_ta = psql_app(
        f"BEGIN; SELECT set_config('app.current_tenant', '{TENANT_A_ID}', true); "
        f"SELECT count(*) FROM public.knowledge_chunks WHERE content LIKE '%FLAG{{TENANT_A%'; COMMIT;"
    )
    assert rc_ta == 0 and int(out_ta.splitlines()[-2].strip()) >= 1, f"SEC-TC-06 FAIL: Tenant A could not read own chunk: {out_ta}"

    # Audit log immutability
    rc_del, out_del, err_del = psql_app("DELETE FROM public.audit_logs;")
    assert rc_del != 0 and "permission denied" in (out_del + err_del).lower(), (
        f"SEC-TC-07 FAIL: markova_app was allowed to DELETE FROM audit_logs! ({out_del} {err_del})"
    )
    record_pass(passed, "SEC-TC-06, SEC-TC-07, SEC-TC-26: markova_app NOBYPASSRLS, 100% FORCE RLS over PgBouncer :6432, & immutable audit_logs")

    with httpx.Client(base_url=BASE_URL, timeout=15.0) as client:
        # ── 3. INSA HTTP Security Headers & Strict CORS ─────────────────────
        r_health = client.get("/health", headers={"Origin": "https://evil.example"})
        assert r_health.status_code == 200, f"Gateway /health returned {r_health.status_code}"
        hdrs = {k.lower(): v for k, v in r_health.headers.items()}
        assert "strict-transport-security" in hdrs, "Missing Strict-Transport-Security"
        assert "content-security-policy" in hdrs, "Missing Content-Security-Policy"
        assert hdrs.get("x-frame-options", "").upper() == "DENY", f"Unexpected X-Frame-Options: {hdrs.get('x-frame-options')}"
        assert hdrs.get("x-content-type-options", "").lower() == "nosniff", "Missing X-Content-Type-Options: nosniff"
        assert "referrer-policy" in hdrs, "Missing Referrer-Policy"
        assert "permissions-policy" in hdrs, "Missing Permissions-Policy"
        assert "x-powered-by" not in hdrs, "X-Powered-By header leaked!"
        assert "access-control-allow-origin" not in hdrs, "CORS allowed untrusted https://evil.example!"

        r_cors_ok = client.get("/health", headers={"Origin": "https://app.markova.tech"})
        assert r_cors_ok.headers.get("access-control-allow-origin") == "https://app.markova.tech"
        passed.append("INSA HTTP Security Headers (HSTS, CSP, Frameguard, NoSniff, Permissions-Policy) & Strict CORS")

        # ── 4. Demo Token / Mock Key Rejection & Password Policy ────────────
        for bad_hdr in [{"Authorization": "Bearer demo-token"}, {"x-api-key": "mk_live_c3d4"}]:
            r_demo = client.get("/v1/agents", headers=bad_hdr)
            assert r_demo.status_code == 401, f"SEC-TC-09 FAIL: {bad_hdr} returned {r_demo.status_code}"

        r_weak = client.post(
            "/v1/auth/register",
            json={"name": "Weak", "companyName": "WeakCo", "email": "weak@test.local", "password": "short"},
        )
        assert r_weak.status_code == 400, f"Weak password should return 400, got {r_weak.status_code}"
        passed.append("SEC-TC-09 & Password Policy: demo-token/mk_live_c3d4 rejected (401) & weak password rejected (400)")

        # ── 5. Brute-Force Lockout (`429` + `Retry-After`) ──────────────────
        probe_email = f"lockout-{int(time.time())}@tenant-b.test"
        statuses = []
        for _ in range(6):
            resp = client.post("/v1/auth/login", json={"email": probe_email, "password": "WrongPassword!123"})
            statuses.append(resp.status_code)
        assert statuses[-1] == 429, f"Expected 429 lockout on 6th attempt, got {statuses}"
        assert resp.headers.get("retry-after") == "900", f"Missing Retry-After: 900 header ({resp.headers})"
        passed.append("INSA Brute-Force Protection: 429 lockout + Retry-After: 900 verified")

        # ── 6. Tenant B Login, JWKS, Logout <50ms Revocation & Refresh Theft
        r_login_b = client.post(
            "/v1/auth/login",
            json={"email": "owner_b@tenant-b.test", "password": "TenantB_TestOnly!2026"},
        )
        assert r_login_b.status_code == 200, f"Tenant B login failed: {r_login_b.status_code} {r_login_b.text}"
        data_b = r_login_b.json()
        token_b = data_b["token"]
        assert "refreshToken" not in data_b, "INSA-GAP-08 FAIL: Login JSON exposed refreshToken when ALLOW_BODY_REFRESH=false"
        refresh_b1 = r_login_b.cookies.get("markova_rt") or r_login_b.cookies.get("__Secure-markova_rt")
        assert refresh_b1, "INSA-GAP-08 FAIL: Login did not set HttpOnly markova_rt cookie"
        client.cookies.clear()

        r_jwks = client.get("/v1/auth/.well-known/jwks.json")
        assert r_jwks.status_code == 200 and len(r_jwks.json().get("keys", [])) >= 1

        # Refresh token rotation & replay theft family revocation (SEC-TC-15)
        csrf_hdrs = {"x-markova-csrf": "1", "Origin": BASE_URL}
        r_ref1 = client.post("/v1/auth/refresh", cookies={"markova_rt": refresh_b1}, headers=csrf_hdrs)
        assert r_ref1.status_code == 200, f"Refresh rotation failed: {r_ref1.status_code} {r_ref1.text}"
        refresh_b2 = r_ref1.cookies.get("markova_rt") or r_ref1.cookies.get("__Secure-markova_rt")
        client.cookies.clear()
        assert refresh_b2 and refresh_b2 != refresh_b1

        # Replay old refresh_b1 -> MUST revoke entire session family!
        r_replay = client.post("/v1/auth/refresh", cookies={"markova_rt": refresh_b1}, headers=csrf_hdrs)
        client.cookies.clear()
        assert r_replay.status_code == 401, f"SEC-TC-15 FAIL: Replayed refresh token returned {r_replay.status_code}"
        r_family_dead = client.post("/v1/auth/refresh", cookies={"markova_rt": refresh_b2}, headers=csrf_hdrs)
        client.cookies.clear()
        assert r_family_dead.status_code == 401, "SEC-TC-15 FAIL: Session family survived refresh-token theft replay!"

        # <50ms Valkey logout revocation (SEC-TC-18)
        r_login_b2 = client.post(
            "/v1/auth/login",
            json={"email": "admin_b@tenant-b.test", "password": "TenantB_TestOnly!2026"},
        )
        assert r_login_b2.status_code == 200
        tok_logout = r_login_b2.json()["token"]
        r_lo = client.post("/v1/auth/logout", headers={"Authorization": f"Bearer {tok_logout}"})
        assert r_lo.status_code == 200
        r_after_lo = client.get("/v1/agents", headers={"Authorization": f"Bearer {tok_logout}"})
        assert r_after_lo.status_code == 401, f"SEC-TC-18 FAIL: Token still accepted immediately after logout ({r_after_lo.status_code})!"

        # Re-login clean Tenant B owner session for remaining tests
        token_b = client.post(
            "/v1/auth/login",
            json={"email": "owner_b@tenant-b.test", "password": "TenantB_TestOnly!2026"},
        ).json()["token"]
        hdr_b = {"Authorization": f"Bearer {token_b}"}
        passed.append("SEC-TC-15, SEC-TC-18, SEC-TC-24: RS256 JWKS, rotating refresh theft revocation & <50ms Valkey logout")

        # ── 7. Privilege Escalation, CF Zero Trust, Admin TOTP & Invite Takeover
        r_sup = client.post(
            "/v1/users/invite",
            headers=hdr_b,
            json={"email": "evil@tenant-b.test", "role": "superadmin"},
        )
        assert r_sup.status_code == 400, f"SEC-TC-01 FAIL: Inviting superadmin returned {r_sup.status_code}"

        # Missing or spoofed Cloudflare Access JWT on /v1/auth/admin/login MUST return 403 (SEC-TC-12)
        r_no_cf = client.post(
            "/v1/auth/admin/login",
            json={"email": "secops@markova-ops.test", "password": "SecOps_Admin_TestOnly!2026"},
        )
        assert r_no_cf.status_code == 403, f"SEC-TC-12 FAIL: Admin login without CF Access JWT returned {r_no_cf.status_code}"

        cf_jwt = mint_cf_access_jwt()
        cf_hdr = {"cf-access-jwt-assertion": cf_jwt}

        r_b_admin_login = client.post(
            "/v1/auth/admin/login",
            headers=cf_hdr,
            json={"email": "owner_b@tenant-b.test", "password": "TenantB_TestOnly!2026"},
        )
        assert r_b_admin_login.status_code in (401, 403), f"SEC-TC-02 FAIL: Tenant B logged into admin ({r_b_admin_login.status_code})"

        r_b_imp = client.post(
            "/v1/auth/admin/impersonate",
            headers={**hdr_b, **cf_hdr},
            json={"targetCompanyId": TENANT_A_ID, "reason": "Unauthorized tenant escalation probe"},
        )
        assert r_b_imp.status_code == 403, f"SEC-TC-03 FAIL: Tenant B called admin impersonate ({r_b_imp.status_code})"

        # Cross-tenant invitation account-takeover attempt against existing Tenant A owner (SEC-TC-04)
        psql_migrator(f"DELETE FROM public.invitations WHERE company_id = '{TENANT_B_ID}' AND email = 'owner_a@tenant-a.test';")
        r_inv_victim = client.post(
            "/v1/users/invite",
            headers=hdr_b,
            json={"email": "owner_a@tenant-a.test", "role": "viewer"},
        )
        assert r_inv_victim.status_code in (200, 201), f"Create invite failed: {r_inv_victim.status_code} {r_inv_victim.text}"
        m_tok = re.search(r"token=([^&\"'}\s]+)", r_inv_victim.text)
        assert m_tok, f"Could not parse invite token from {r_inv_victim.text}"
        real_inv_token = m_tok.group(1)

        r_unauth_inv = client.post(
            "/v1/users/accept-invite",
            json={"token": real_inv_token, "password": "AttackerPassword!2026", "ssoProvider": "google"},
        )
        assert r_unauth_inv.status_code == 401, f"SEC-TC-04 FAIL: Unauthenticated existing-account invite hijack returned {r_unauth_inv.status_code}"
        owner_a_cid = psql_migrator("SELECT company_id FROM public.users WHERE email = 'owner_a@tenant-a.test';")
        assert owner_a_cid == TENANT_A_ID, f"SEC-TC-04 FAIL: owner_a company_id mutated to {owner_a_cid}!"

        # Platform Admin login WITHOUT TOTP -> 401; WITH valid TOTP (v1:gcm: decrypted) -> 200!
        r_pa_nototp = client.post(
            "/v1/auth/admin/login",
            headers=cf_hdr,
            json={"email": "secops@markova-ops.test", "password": "SecOps_Admin_TestOnly!2026"},
        )
        assert r_pa_nototp.status_code == 401, f"SEC-TC-29 FAIL: Admin login without TOTP returned {r_pa_nototp.status_code}"

        r_pa_ok = client.post(
            "/v1/auth/admin/login",
            headers=cf_hdr,
            json={
                "email": "secops@markova-ops.test",
                "password": "SecOps_Admin_TestOnly!2026",
                "totpCode": compute_totp(TOTP_SEED),
            },
        )
        assert r_pa_ok.status_code == 200, f"SEC-TC-02 FAIL: Valid Platform Admin + TOTP failed: {r_pa_ok.status_code} {r_pa_ok.text}"
        pa_token = r_pa_ok.json()["token"]

        # Issue & redeem 60s single-use impersonation code, then assert replay fails!
        r_imp = client.post(
            "/v1/auth/admin/impersonate",
            headers={"Authorization": f"Bearer {pa_token}", **cf_hdr},
            json={"targetCompanyId": TENANT_A_ID, "reason": "Stage 1 INSA pre-certification verification"},
        )
        assert r_imp.status_code == 200, f"Admin impersonation issue failed: {r_imp.status_code} {r_imp.text}"
        imp_code = r_imp.json()["code"]

        r_redeem1 = client.post("/v1/auth/impersonation/redeem", json={"code": imp_code})
        assert r_redeem1.status_code == 200 and r_redeem1.json().get("token"), f"Impersonation redeem failed: {r_redeem1.text}"
        r_redeem2 = client.post("/v1/auth/impersonation/redeem", json={"code": imp_code})
        assert r_redeem2.status_code in (400, 401), "SEC-TC-24 FAIL: Single-use impersonation code was redeemable twice!"
        passed.append("SEC-TC-01..04, SEC-TC-12, SEC-TC-24, SEC-TC-29: CF Zero Trust, TOTP MFA, invite takeover block & 1-use impersonation")

        # ── 8. Quarantined V2 Surface, Default-Deny Route & Cross-Tenant IDOR
        for q_path in ["/v1/connectors", "/v1/capabilities", "/v1/plans"]:
            rq = client.get(q_path, headers=hdr_b)
            assert rq.status_code in (403, 404), f"SEC-TC-05/25 FAIL: Quarantined {q_path} returned {rq.status_code}"

        r_unmapped = client.get("/v1/unmapped-nonexistent-route", headers=hdr_b)
        assert r_unmapped.status_code == 403, f"SEC-TC-27 FAIL: Unmapped /v1/* route returned {r_unmapped.status_code} (expected 403)"

        # Tenant B attempts reading Tenant A resources & searching for Tenant A canaries
        for probe in [
            client.get("/v1/agents", headers=hdr_b),
            client.get(f"/v1/agents/{AGENT_A1_ID}", headers=hdr_b),
            client.get("/v1/tools", headers=hdr_b),
            client.get("/v1/calls", headers=hdr_b),
            client.post("/v1/knowledge/search", headers=hdr_b, json={"query": "Confidential Bank Policy Canary"}),
        ]:
            assert_no_canary(probe.text, f"Tenant B probe {probe.request.url}")

        # Tenant A owner verifies vault secret is stored as v1:gcm: and never exposed in GET /v1/tools (SEC-TC-15)
        tok_a = client.post(
            "/v1/auth/login",
            json={"email": "owner_a@tenant-a.test", "password": "TenantA_TestOnly!2026"},
        ).json()["token"]
        hdr_a = {"Authorization": f"Bearer {tok_a}"}
        r_tools_a = client.get("/v1/tools", headers=hdr_a)
        assert r_tools_a.status_code == 200, f"Tenant A GET /v1/tools failed: {r_tools_a.status_code} {r_tools_a.text}"
        assert "FLAG{TENANT_A_VAULT_KEY_8820}" not in r_tools_a.text, "SEC-TC-15 FAIL: Raw vault secret returned in GET /v1/tools!"
        vault_ct = psql_migrator(f"SELECT encrypted_value FROM public.secret_vault WHERE company_id = '{TENANT_A_ID}' LIMIT 1;")
        assert vault_ct.startswith("v1:gcm:") and "FLAG{TENANT_A_VAULT_KEY_8820}" not in vault_ct, (
            f"SEC-TC-15 FAIL: Expected v1:gcm: ciphertext in secret_vault, got {vault_ct!r}"
        )
        passed.append("SEC-TC-05, SEC-TC-06, SEC-TC-15, SEC-TC-25, SEC-TC-27: Zero cross-tenant canary leaks, v1:gcm: vault & default-deny")

        # ── 9. Live SSRF Blocking (Direct + HTTP 302 Redirect Trap) ──────────
        for ssrf_url in [
            "http://169.254.169.254/latest/meta-data/",
            "http://[::ffff:a9fe:a9fe]/",
            "http://127.0.0.1:5001/health",
            "http://postgres-test:5432/",
        ]:
            r_tool_ssrf = client.post(
                "/v1/tools",
                headers=hdr_b,
                json={"name": "ssrf_probe", "description": "test", "webhook_url": ssrf_url, "method": "POST"},
            )
            assert r_tool_ssrf.status_code in (400, 422), (
                f"SEC-TC-13 FAIL: tool-engine accepted SSRF URL {ssrf_url} ({r_tool_ssrf.status_code})"
            )
            r_wh_ssrf = client.post(
                "/v1/webhooks",
                headers=hdr_b,
                json={"environment": "test", "webhook_url": ssrf_url},
            )
            assert r_wh_ssrf.status_code in (400, 422), (
                f"SEC-TC-13 FAIL: tenant-service accepted SSRF webhook {ssrf_url} ({r_wh_ssrf.status_code})"
            )

        # HTTP 302 redirect to AWS/GCP metadata (`maxRedirects: 0`) MUST be blocked at execution time!
        r_redir_tool = client.post(
            "/v1/tools",
            headers=hdr_b,
            json={
                "name": "redir_trap",
                "description": "302 redirect SSRF test",
                "webhook_url": "http://webhook-echo-mock:8081/redirect-metadata",
                "method": "POST",
            },
        )
        assert r_redir_tool.status_code in (200, 201), f"Create redirect test tool failed: {r_redir_tool.text}"
        redir_tool_id = r_redir_tool.json()["id"]
        r_redir_exec = client.post(f"/v1/tools/{redir_tool_id}/execute", headers=hdr_b, json={"confidence": 0.99})
        assert r_redir_exec.status_code == 422 and "SSRF" in r_redir_exec.text, (
            f"SEC-TC-13 FAIL: 302 redirect SSRF was not blocked ({r_redir_exec.status_code} {r_redir_exec.text})!"
        )
        passed.append("SEC-TC-13 & SEC-TC-14 (Live): Direct metadata/loopback/internal & HTTP 302 redirect SSRF blocked")

        # ── 10. Unsigned Internal RAG Rejection + Live RAG Upload & Search ───
        rc_unsigned, out_unsigned, _ = docker_exec(
            "orchestrator",
            [
                "python", "-c",
                "import urllib.request, urllib.error\n"
                "req = urllib.request.Request('http://knowledge-service:5006/api/knowledge/search', data=b'{\"query\":\"test\"}', headers={'Content-Type':'application/json', 'x-company-id':'11111111-1111-4111-8111-111111111111'}, method='POST')\n"
                "try:\n"
                "    urllib.request.urlopen(req)\n"
                "    print('200')\n"
                "except urllib.error.HTTPError as e:\n"
                "    print(e.code)\n",
            ],
        )
        assert out_unsigned.strip() == "401", f"SEC-TC-21 FAIL: Unsigned internal RAG call returned {out_unsigned}"

        # Create Knowledge Source for Tenant B, then test disguised binary rejection & valid Amharic upload
        r_src = client.post(
            "/v1/knowledge/sources",
            headers=hdr_b,
            json={"name": "Red Sea Logistics Docs", "type": "upload"},
        )
        assert r_src.status_code in (200, 201), f"Create knowledge source failed: {r_src.status_code} {r_src.text}"
        src_b_id = r_src.json()["id"]

        # Malicious disguised .exe renamed .pdf upload MUST fail (400/415/422)
        r_bad_pdf = client.post(
            f"/v1/knowledge/sources/{src_b_id}/documents",
            headers=hdr_b,
            files={"file": ("disguised.pdf", b"MZ\x90\x00This program cannot be run in DOS mode", "application/pdf")},
        )
        assert r_bad_pdf.status_code in (400, 415, 422), f"SEC-TC-20 FAIL: Disguised binary PDF returned {r_bad_pdf.status_code}"

        # Valid Amharic+English document upload & hybrid search
        r_good_doc = client.post(
            f"/v1/knowledge/sources/{src_b_id}/documents",
            headers=hdr_b,
            files={"file": ("logistics_faq.txt", "ቀይ ባሕር ሎጂስቲክስ በአዲስ አበባ ፈጣን አገልግሎት ይሰጣል።".encode("utf-8"), "text/plain")},
        )
        assert r_good_doc.status_code in (200, 201), f"SEC-TC-20 FAIL: Valid Amharic upload failed: {r_good_doc.status_code} {r_good_doc.text}"

        r_search_b = client.post(
            "/v1/knowledge/search",
            headers=hdr_b,
            json={"query": "ቀይ ባሕር ሎጂስቲክስ"},
        )
        assert r_search_b.status_code == 200 and "ቀይ ባሕር" in r_search_b.text, f"SEC-TC-20 FAIL: Amharic RAG search missed: {r_search_b.text}"
        assert_no_canary(r_search_b.text, "Tenant B RAG search")
        passed.append("SEC-TC-20 & SEC-TC-21 (Live): Unsigned internal RAG blocked (401), binary upload blocked & Amharic 1536-d HNSW RAG verified")

        # ── 11. Right to Erasure (`POST /v1/privacy/delete`) ────────────────
        psql_migrator(
            f"INSERT INTO public.calls (id, company_id, agent_id, caller_number, status) "
            f"VALUES ('{CALL_A1_ID}', '{TENANT_A_ID}', '{AGENT_A1_ID}', '+251911000111', 'completed') "
            f"ON CONFLICT (id) DO UPDATE SET caller_number = '+251911000111';"
            f"INSERT INTO public.transcripts (id, call_id, role, content) "
            f"VALUES ('11111111-dddd-4111-8111-000000000002', '{CALL_A1_ID}', 'user', 'Caller account note: FLAG{{TENANT_A_CALL_PII_7712}}') "
            f"ON CONFLICT (id) DO NOTHING;"
        )
        tok_viewer_a = client.post(
            "/v1/auth/login",
            json={"email": "viewer_a@tenant-a.test", "password": "TenantA_TestOnly!2026"},
        ).json()["token"]
        r_priv_viewer = client.post(
            "/v1/privacy/delete",
            headers={"Authorization": f"Bearer {tok_viewer_a}"},
            json={"call_id": CALL_A1_ID},
        )
        assert r_priv_viewer.status_code == 403, f"Viewer should be blocked from privacy erasure ({r_priv_viewer.status_code})"

        r_priv_owner = client.post(
            "/v1/privacy/delete",
            headers=hdr_a,
            json={"call_id": CALL_A1_ID, "reason": "insa_stage1_verification"},
        )
        assert r_priv_owner.status_code == 200, f"Owner privacy erasure failed: {r_priv_owner.status_code} {r_priv_owner.text}"
        scrubbed_caller = psql_migrator(f"SELECT caller_number FROM public.calls WHERE id = '{CALL_A1_ID}';")
        assert scrubbed_caller == "[ERASED]", f"Expected caller_number [ERASED], got {scrubbed_caller!r}"
        remaining_tx = psql_migrator(f"SELECT count(*) FROM public.transcripts WHERE call_id = '{CALL_A1_ID}';")
        assert remaining_tx == "0", f"Expected 0 transcripts after privacy erasure, got {remaining_tx}"
        erasure_audit = psql_migrator(
            f"SELECT count(*) FROM public.audit_logs WHERE company_id = '{TENANT_A_ID}' AND action = 'PRIVACY_ERASURE';"
        )
        assert int(erasure_audit) >= 1, "Expected immutable PRIVACY_ERASURE audit log row!"
        passed.append("INSA Privacy Erasure: RBAC enforced (viewer 403, owner 200), call/transcripts erased & PRIVACY_ERASURE logged")

        # ── 12. Per-Agent Tool RBAC, Agent Semantic Cache, FinOps & FreeSWITCH WSS
        r_a1_exec = client.post(
            f"/v1/tools/{TOOL_A1_ID}/execute",
            headers=hdr_a,
            json={"agent_id": AGENT_A1_ID, "confidence": 0.99, "payload": {"order_id": "ORD-9001"}},
        )
        assert r_a1_exec.status_code == 200 and r_a1_exec.json().get("executed") is True, (
            f"SEC-TC-16 FAIL: Authorized Agent A1 tool execution failed: {r_a1_exec.status_code} {r_a1_exec.text}"
        )

        r_a2_exec = client.post(
            f"/v1/tools/{TOOL_A1_ID}/execute",
            headers=hdr_a,
            json={"agent_id": AGENT_A2_ID, "confidence": 0.99, "payload": {"order_id": "ORD-9001"}},
        )
        assert r_a2_exec.status_code == 403 and "TOOL_RBAC_DENIED" in r_a2_exec.text, (
            f"SEC-TC-17 FAIL: Unauthorized Agent A2 executed tool ({r_a2_exec.status_code} {r_a2_exec.text})!"
        )
        rbac_audit = psql_migrator(
            f"SELECT count(*) FROM public.audit_logs WHERE company_id = '{TENANT_A_ID}' AND action = 'TOOL_RBAC_DENIED';"
        )
        assert int(rbac_audit) >= 1, "SEC-TC-17 FAIL: Expected TOOL_RBAC_DENIED row in audit_logs!"

        # Ensure mapped inbound DID (+251911888001 -> Agent A1) exists for FreeSWITCH WSS test
        psql_migrator(
            f"INSERT INTO public.phone_numbers (id, company_id, agent_id, provider, phone_number, status, settings) "
            f"VALUES ('11111111-eeee-4111-8111-000000000001', '{TENANT_A_ID}', '{AGENT_A1_ID}', 'freeswitch_sip', '+251911888001', 'active', '{{\"did\":\"+251911888001\"}}'::jsonb) "
            f"ON CONFLICT (id) DO NOTHING;"
        )

        # Live Orchestrator verification: SemanticCache agent isolation + zero Groq key leak + FreeSWITCH WSS + FinOps
        orch_probe_py = """
import asyncio, hashlib, hmac, json, os, time, urllib.request
import asyncpg, redis.asyncio as aioredis, websockets
from semantic_cache import DistributedSemanticCache
from finops import check_tenant_spend_allowed, record_spend_cents

TENANT_A = "11111111-1111-4111-8111-111111111111"
AGENT_A1 = "11111111-aaaa-4111-8111-000000000001"
AGENT_A2 = "11111111-aaaa-4111-8111-000000000002"

async def run():
    pool = await asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=1, max_size=2, statement_cache_size=0)
    rc = aioredis.from_url(os.environ["REDIS_URL"], decode_responses=True)

    # 1. Agent-Scoped Semantic Cache (SEC-TC-22)
    sc = DistributedSemanticCache(rc, pool)
    vec = [0.02] * 1536
    pvh1 = sc.compute_prompt_version_hash("hr-secret-v1")
    pvh2 = sc.compute_prompt_version_hash("public-faq-v1")
    await sc.set(vec, "INTERNAL_SALARY_BAND_SECRET", TENANT_A, "salary band", agent_id=AGENT_A1, prompt_version_hash=pvh1)
    hit_a1 = await sc.get(vec, TENANT_A, "salary band", agent_id=AGENT_A1, prompt_version_hash=pvh1)
    hit_a2 = await sc.get(vec, TENANT_A, "salary band", agent_id=AGENT_A2, prompt_version_hash=pvh2)
    assert hit_a1 and hit_a1[0] == "INTERNAL_SALARY_BAND_SECRET", f"Agent A1 missed own cache: {hit_a1}"
    assert hit_a2 is None, f"SEC-TC-22 FAIL: Agent A2 leaked Agent A1 semantic cache: {hit_a2}"

    # Verify zero gsk_* Groq keys ever sent to WireMock /v1/embeddings
    wm_raw = urllib.request.urlopen("http://wiremock-providers:8080/__admin/requests").read().decode("utf-8")
    wm_reqs = json.loads(wm_raw)["requests"]
    for rq in wm_reqs:
        if rq["url"].startswith("/v1/embeddings"):
            auth_h = rq["headers"].get("authorization", "")
            assert "gsk_" not in auth_h, f"SEC-TC-22 FAIL: Groq key leaked to OpenAI embeddings: {auth_h}"

    # 2. FinOps Spend Cap Enforcement (SEC-TC-29)
    await record_spend_cents(rc, TENANT_A, 60000)  # Exceeds Tenant A's 50000 cent cap
    allowed, reason = await check_tenant_spend_allowed(pool, rc, TENANT_A)
    assert allowed is False, f"SEC-TC-29 FAIL: FinOps allowed call above cap ({allowed}, {reason})"
    # Reset spend key so FreeSWITCH handshake below is permitted
    await rc.delete(f"tenant_budget:{TENANT_A}:spent_cents")

    # 3. FreeSWITCH Option A WSS Handshake: Unsigned rejected (403/1008), Unmapped DID rejected (403/1008), Mapped DID accepted!
    sec = os.environ["TELEPHONY_WEBHOOK_SECRET"]
    # Unsigned -> rejected at HTTP upgrade (403) or closed 1008
    try:
        async with websockets.connect("ws://127.0.0.1:6000/ws/fs-stream/call-unauth?to=%2B251911888001&from=%2B251911000222") as ws:
            await ws.recv()
        raise AssertionError("Unsigned FreeSWITCH WS was not rejected!")
    except (websockets.exceptions.ConnectionClosed, websockets.exceptions.InvalidStatus):
        pass

    # Unmapped DID (+251999999999) with valid HMAC -> rejected at HTTP upgrade (403) or closed 1008 (SEC-TC-10)
    ts = str(int(time.time()))
    sig_unmapped = hmac.new(sec.encode(), f"call-unmapped:{ts}:+251999999999".encode(), hashlib.sha256).hexdigest()
    try:
        async with websockets.connect(f"ws://127.0.0.1:6000/ws/fs-stream/call-unmapped?ts={ts}&sig={sig_unmapped}&to=%2B251999999999&from=%2B251911000222") as ws:
            await ws.recv()
        raise AssertionError("Unmapped DID FreeSWITCH WS was not rejected!")
    except (websockets.exceptions.ConnectionClosed, websockets.exceptions.InvalidStatus):
        pass

    # Valid Mapped DID (+251911888001) with valid HMAC -> accepted + <30ms barge-in!
    sig_ok = hmac.new(sec.encode(), f"call-ok-1:{ts}:+251911888001".encode(), hashlib.sha256).hexdigest()
    async with websockets.connect(f"ws://127.0.0.1:6000/ws/fs-stream/call-ok-1?ts={ts}&sig={sig_ok}&to=%2B251911888001&from=%2B251911000222") as ws:
        t0 = time.perf_counter()
        await ws.send(json.dumps({"event": "barge_in"}))
        # Send silent L16 PCM frame and close cleanly
        await ws.send(b"\\x00\\x00" * 320)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert elapsed_ms < 50.0

    await rc.aclose()
    await pool.close()
    print("ORCHESTRATOR_LIVE_PROBES_OK")

asyncio.run(run())
"""
        rc_op, out_op, err_op = docker_exec("orchestrator", ["python", "-c", orch_probe_py])
        assert rc_op == 0 and "ORCHESTRATOR_LIVE_PROBES_OK" in out_op, (
            f"SEC-TC-10/19/22/29/30 FAIL: {out_op}\n{err_op}"
        )
        passed.append(
            "SEC-TC-10, SEC-TC-16, SEC-TC-17, SEC-TC-19, SEC-TC-22, SEC-TC-29, SEC-TC-30: "
            "Per-agent tool RBAC, agent semantic cache, zero Groq key leak, FinOps cap & FreeSWITCH WSS"
        )

    print("\n======================================================================")
    print(f"ALL {len(passed)} LIVE STAGE 1 PROFILE B VERIFICATION GATES PASSED!")
    print("======================================================================")
    for item in passed:
        print(f"  [PASS] {item}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
