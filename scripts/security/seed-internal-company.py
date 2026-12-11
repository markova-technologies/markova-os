#!/usr/bin/env python3
"""
Idempotently provision the platform-owned internal company for public lead intake
(`POST /api/contact` -> `CONTACT_LEAD_COMPANY_ID`, A6 / INSA-GAP-06).
Prints only the UUID of the internal company on stdout.
"""

import os
import sys

import psycopg2

INTERNAL_COMPANY_ID = os.environ.get(
    "CONTACT_LEAD_COMPANY_ID",
    "00000000-0000-4000-8000-000000000099",
).strip()


def main() -> int:
    dsn = os.environ.get("DIRECT_DATABASE_URL") or os.environ.get("DATABASE_URL")
    if not dsn:
        print("FATAL: DIRECT_DATABASE_URL or DATABASE_URL is required.", file=sys.stderr)
        return 1

    conn = psycopg2.connect(dsn)
    conn.autocommit = True
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO public.companies (id, name, slug, plan, status)
                VALUES (%s::uuid, 'Markova Internal Leads', 'markova-internal-leads', 'enterprise', 'active')
                ON CONFLICT (id) DO NOTHING
                RETURNING id;
                """,
                (INTERNAL_COMPANY_ID,),
            )
            row = cur.fetchone()
            if not row:
                cur.execute(
                    "SELECT id FROM public.companies WHERE id = %s::uuid LIMIT 1;",
                    (INTERNAL_COMPANY_ID,),
                )
                row = cur.fetchone()
            print(str(row[0]))
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
