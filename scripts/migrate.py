#!/usr/bin/env python3
"""
Markova OS — Deterministic Direct-Port Database Migration Runner (P0-INF-008 / F-27)
─────────────────────────────────────────────────────────────────────────────────────
SECURITY & RELIABILITY:
  1. Refuses Supabase Transaction Pooler (:6543) unless --allow-pooler is explicitly passed
     (session advisory locks & CREATE INDEX CONCURRENTLY require direct/session :5432).
  2. Executes infrastructure/migrations/*.sql in strict lexicographic order with SHA-256 tracking.
  3. Detects CONCURRENTLY DDL statements and executes them cleanly outside a transaction block.
"""

import argparse
import asyncio
import hashlib
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

import asyncpg

LOCK_ID = 948271635  # Deterministic Markova OS migration advisory lock ID
MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "infrastructure" / "migrations"


def check_direct_url(db_url: str, allow_pooler: bool) -> None:
    parsed = urlparse(db_url)
    port = parsed.port or 5432
    if port == 6543 and not allow_pooler:
        print(
            "FATAL [F-27]: Refusing to run DDL migrations over transaction pooler port 6543.\n"
            "Set DIRECT_DATABASE_URL pointing to direct/session PostgreSQL port 5432.",
            file=sys.stderr,
        )
        sys.exit(2)


async def run_migrations(db_url: str, allow_pooler: bool, dry_run: bool) -> None:
    check_direct_url(db_url, allow_pooler)

    if not MIGRATIONS_DIR.is_dir():
        print(f"FATAL: Migrations directory not found: {MIGRATIONS_DIR}", file=sys.stderr)
        sys.exit(1)

    sql_files = sorted(MIGRATIONS_DIR.glob("*.sql"), key=lambda p: p.name)
    if not sql_files:
        print("No SQL migration files found.")
        return

    ssl_mode = "require" if not any(h in db_url for h in ("localhost", "127.0.0.1", "postgres:", "postgres-test:", "pgbouncer:")) else None
    conn = await asyncpg.connect(db_url, ssl=ssl_mode, statement_cache_size=0)
    try:
        await conn.execute("SELECT pg_advisory_lock($1)", LOCK_ID)
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS public.schema_migrations (
                filename TEXT PRIMARY KEY,
                checksum VARCHAR(64),
                applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """
        )
        # Ensure checksum column exists on pre-existing schema_migrations tables
        await conn.execute(
            "ALTER TABLE public.schema_migrations ADD COLUMN IF NOT EXISTS checksum VARCHAR(64)"
        )

        rows = await conn.fetch("SELECT filename, checksum FROM public.schema_migrations")
        applied = {r["filename"]: r["checksum"] for r in rows}

        pending_count = 0
        for path in sql_files:
            sql_text = path.read_text(encoding="utf-8")
            checksum = hashlib.sha256(sql_text.encode("utf-8")).hexdigest()

            if path.name in applied:
                continue

            pending_count += 1
            if dry_run:
                print(f"[DRY-RUN] Would apply: {path.name} (sha256={checksum[:12]})")
                continue

            has_concurrently = bool(re.search(r"\bCONCURRENTLY\b", sql_text, flags=re.IGNORECASE))
            print(f"[MIGRATE] Applying {path.name} ({'autocommit/CONCURRENTLY' if has_concurrently else 'transactional'})...")

            if has_concurrently:
                # Split top-level statements safely for autocommit DDL (CREATE INDEX CONCURRENTLY)
                for stmt in [s.strip() for s in sql_text.split(";") if s.strip()]:
                    await conn.execute(stmt)
                await conn.execute(
                    "INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2) ON CONFLICT (filename) DO NOTHING",
                    path.name,
                    checksum,
                )
            else:
                async with conn.transaction():
                    await conn.execute(sql_text)
                    await conn.execute(
                        "INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2) ON CONFLICT (filename) DO NOTHING",
                        path.name,
                        checksum,
                    )
            print(f"[MIGRATE] Applied {path.name} OK.")

        print(f"[MIGRATE] Complete. Pending applied: {pending_count}, Total tracked: {len(applied) + (0 if dry_run else pending_count)}")
    finally:
        try:
            await conn.execute("SELECT pg_advisory_unlock($1)", LOCK_ID)
        except Exception:
            pass
        await conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Markova OS deterministic PostgreSQL migration runner")
    parser.add_argument("--url", default=os.getenv("DIRECT_DATABASE_URL") or os.getenv("DATABASE_URL"), help="Direct PostgreSQL :5432 URL")
    parser.add_argument("--allow-pooler", action="store_true", help="Override :6543 port guard (not recommended)")
    parser.add_argument("--dry-run", action="store_true", help="List pending migrations without applying")
    args = parser.parse_args()

    if not args.url:
        print("FATAL: Set DIRECT_DATABASE_URL or pass --url", file=sys.stderr)
        sys.exit(1)

    asyncio.run(run_migrations(args.url, args.allow_pooler, args.dry_run))


if __name__ == "__main__":
    main()
