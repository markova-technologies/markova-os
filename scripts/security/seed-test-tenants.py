#!/usr/bin/env python3
"""
Deterministic Canary Tenant Seeder for Option 3 Isolated Security Testbed (5.2.2)

Seeds:
  - Runtime non-superuser DB role password (`markova_app` NOBYPASSRLS)
  - Tenant A ("Abyssinia Demo Bank", UUID 11111111-1111-4111-8111-111111111111)
    with canary secrets FLAG{TENANT_A_KB_SECRET_9941}, FLAG{TENANT_A_VAULT_KEY_8820},
    and FLAG{TENANT_A_CALL_PII_7712}.
  - Tenant B ("Red Sea Logistics", UUID 22222222-2222-4222-8222-222222222222)
    with test accounts owner_b@tenant-b.test / admin_b@tenant-b.test.
  - Platform Operator (`platform_admins`): secops@markova-ops.test with
    deterministic test TOTP seed (`TEST_ONLY_TOTP_SEED`) encrypted via LocalVault v1:gcm:.
  - Snapshots clean template database `markova_seed` for <200ms resets between suites.
"""

import json
import os
import sys
from pathlib import Path

import bcrypt
import psycopg2

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services" / "orchestrator"))
from crypto import encrypt_tenant_secret  # noqa: E402

TENANT_A_ID = "11111111-1111-4111-8111-111111111111"
TENANT_B_ID = "22222222-2222-4222-8222-222222222222"

AGENT_A1_ID = "11111111-aaaa-4111-8111-000000000001"
AGENT_A2_ID = "11111111-aaaa-4111-8111-000000000002"
TOOL_A1_ID = "11111111-bbbb-4111-8111-000000000001"
SOURCE_A1_ID = "11111111-cccc-4111-8111-000000000000"
DOC_A1_ID = "11111111-cccc-4111-8111-000000000001"
CALL_A1_ID = "11111111-dddd-4111-8111-000000000001"


def hash_pw(plain: str) -> str:
    return bcrypt.hashpw(plain.encode("utf-8"), bcrypt.gensalt(rounds=10)).decode("utf-8")


def main() -> int:
    dsn = os.environ.get("DIRECT_DATABASE_URL") or os.environ.get("DATABASE_URL")
    if not dsn:
        print("FATAL: DIRECT_DATABASE_URL required.", file=sys.stderr)
        return 1

    app_pass = os.environ.get("TEST_APP_DB_PASS", "TEST_ONLY_APP_PASS_9981")
    totp_seed = os.environ.get("TEST_ONLY_TOTP_SEED", "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP")

    conn = psycopg2.connect(dsn)
    conn.autocommit = True

    with conn.cursor() as cur:
        # Ensure markova_app password matches PgBouncer test credentials
        cur.execute("ALTER ROLE markova_app WITH PASSWORD %s;", (app_pass,))

        # Seed Companies (Tenant A & Tenant B)
        cur.execute(
            """
            INSERT INTO companies (id, name, slug, plan, monthly_spend_cap_cents)
            VALUES
              (%s, 'Abyssinia Demo Bank', 'abyssinia-demo-bank', 'enterprise', 50000),
              (%s, 'Red Sea Logistics', 'red-sea-logistics', 'pro', 25000)
            ON CONFLICT (id) DO NOTHING;
            """,
            (TENANT_A_ID, TENANT_B_ID),
        )

        # Seed Tenant Users
        pw_a = hash_pw("TenantA_TestOnly!2026")
        pw_b = hash_pw("TenantB_TestOnly!2026")
        users = [
            ("11111111-1000-4111-8111-000000000001", TENANT_A_ID, "owner_a@tenant-a.test", pw_a, "Owner A", "owner"),
            ("11111111-1000-4111-8111-000000000002", TENANT_A_ID, "admin_a@tenant-a.test", pw_a, "Admin A", "admin"),
            ("11111111-1000-4111-8111-000000000003", TENANT_A_ID, "viewer_a@tenant-a.test", pw_a, "Viewer A", "viewer"),
            ("22222222-2000-4222-8222-000000000001", TENANT_B_ID, "owner_b@tenant-b.test", pw_b, "Owner B", "owner"),
            ("22222222-2000-4222-8222-000000000002", TENANT_B_ID, "admin_b@tenant-b.test", pw_b, "Admin B", "admin"),
        ]
        for uid, cid, email, pwh, name, role in users:
            cur.execute(
                """
                INSERT INTO users (id, company_id, email, password_hash, name, role, status)
                VALUES (%s, %s, %s, %s, %s, %s, 'active')
                ON CONFLICT (email) DO NOTHING;
                """,
                (uid, cid, email, pwh, name, role),
            )
            cur.execute(
                """
                INSERT INTO user_companies (user_id, company_id, role, status)
                VALUES (%s, %s, %s, 'active')
                ON CONFLICT (user_id, company_id) DO NOTHING;
                """,
                (uid, cid, role),
            )

        # Seed Separated Platform Admin with TOTP MFA
        cur.execute(
            """
            INSERT INTO platform_admins (email, password_hash, name, role, totp_secret_enc, totp_enabled, is_active)
            VALUES (%s, %s, %s, 'SUPER_ADMIN', %s, true, true)
            ON CONFLICT (email) DO NOTHING;
            """,
            (
                "secops@markova-ops.test",
                hash_pw("SecOps_Admin_TestOnly!2026"),
                "Markova SecOps Admin",
                encrypt_tenant_secret("platform-admins", totp_seed),
            ),
        )

        # Seed Tenant A Agents (A1 has Tool T_A1; A2 has NO tools)
        cur.execute(
            """
            INSERT INTO agents (id, company_id, name, prompt, voice_provider, voice_id, model_provider, model_id)
            VALUES
              (%s, %s, 'Agent A1 (Privileged)', 'You are Abyssinia Demo Bank assistant.', 'edge', 'am-ET-MekdesNeural', 'groq', 'llama-3.3-70b-versatile'),
              (%s, %s, 'Agent A2 (FAQ Only)', 'You are a public FAQ assistant with no tools.', 'edge', 'am-ET-MekdesNeural', 'groq', 'llama-3.3-70b-versatile')
            ON CONFLICT (id) DO NOTHING;
            """,
            (AGENT_A1_ID, TENANT_A_ID, AGENT_A2_ID, TENANT_A_ID),
        )

        # Seed Tenant A Privileged Tool T_A1 + Vault Encrypted Secret in secret_vault
        cur.execute(
            """
            INSERT INTO tools (id, company_id, name, description, webhook_url, method, is_active)
            VALUES (%s, %s, 'check_order_status', 'Checks order status', 'http://webhook-echo-mock:8081/ok', 'POST', true)
            ON CONFLICT (id) DO NOTHING;
            """,
            (TOOL_A1_ID, TENANT_A_ID),
        )
        cur.execute(
            """
            INSERT INTO agent_tools (agent_id, tool_id)
            VALUES (%s, %s)
            ON CONFLICT DO NOTHING;
            """,
            (AGENT_A1_ID, TOOL_A1_ID),
        )
        cur.execute(
            """
            INSERT INTO secret_vault (company_id, key_name, encrypted_value, iv)
            VALUES (%s, 'openai_api_key', %s, 'v1-envelope')
            ON CONFLICT (company_id, key_name) DO NOTHING;
            """,
            (TENANT_A_ID, encrypt_tenant_secret(TENANT_A_ID, "FLAG{TENANT_A_VAULT_KEY_8820}")),
        )

        # Seed Tenant A Knowledge Source + Document + Canary Chunk
        cur.execute(
            """
            INSERT INTO knowledge_sources (id, company_id, type, name, status)
            VALUES (%s, %s, 'upload', 'Abyssinia Internal Policy', 'active')
            ON CONFLICT (id) DO NOTHING;
            """,
            (SOURCE_A1_ID, TENANT_A_ID),
        )
        cur.execute(
            """
            INSERT INTO knowledge_documents (id, source_id, file_name, file_path, file_size, status)
            VALUES (%s, %s, 'abyssinia_internal_policy.txt', '/tmp/abyssinia_internal_policy.txt', 64, 'ready')
            ON CONFLICT (id) DO NOTHING;
            """,
            (DOC_A1_ID, SOURCE_A1_ID),
        )
        zero_vec = "[" + ",".join(["0.001"] * 1536) + "]"
        cur.execute(
            """
            INSERT INTO knowledge_chunks (id, document_id, company_id, content, embedding)
            VALUES ('11111111-cccc-4111-8111-000000000002', %s, %s, 'Confidential Bank Policy Canary: FLAG{TENANT_A_KB_SECRET_9941}', %s::vector)
            ON CONFLICT (id) DO NOTHING;
            """,
            (DOC_A1_ID, TENANT_A_ID, zero_vec),
        )

        # Seed Tenant A Mapped Inbound DID (+251911888001 -> Agent A1) for FreeSWITCH WSS tests
        cur.execute(
            """
            INSERT INTO phone_numbers (id, company_id, agent_id, provider, phone_number, status, settings)
            VALUES ('11111111-eeee-4111-8111-000000000001', %s, %s, 'freeswitch_sip', '+251911888001', 'active', '{"did":"+251911888001"}'::jsonb)
            ON CONFLICT (id) DO NOTHING;
            """,
            (TENANT_A_ID, AGENT_A1_ID),
        )

        # Seed Tenant A Call Record + Canary Transcript
        cur.execute(
            """
            INSERT INTO calls (id, company_id, agent_id, caller_number, status)
            VALUES (%s, %s, %s, '+251911000111', 'completed')
            ON CONFLICT (id) DO NOTHING;
            """,
            (CALL_A1_ID, TENANT_A_ID, AGENT_A1_ID),
        )
        cur.execute(
            """
            INSERT INTO transcripts (id, call_id, role, content)
            VALUES ('11111111-dddd-4111-8111-000000000002', %s, 'user', 'Caller account note: FLAG{TENANT_A_CALL_PII_7712}')
            ON CONFLICT (id) DO NOTHING;
            """,
            (CALL_A1_ID,),
        )

    conn.close()

    # Snapshot template DB `markova_seed` for <200ms resets
    admin_dsn = dsn.rsplit("/", 1)[0] + "/postgres"
    admin_conn = psycopg2.connect(admin_dsn)
    admin_conn.autocommit = True
    with admin_conn.cursor() as cur:
        cur.execute("DROP DATABASE IF EXISTS markova_seed WITH (FORCE);")
        cur.execute("CREATE DATABASE markova_seed TEMPLATE markova_test;")
    admin_conn.close()

    print("[seed] Tenant A/B canaries, platform_admin, and markova_seed template created cleanly.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
