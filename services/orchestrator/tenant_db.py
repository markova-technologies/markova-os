"""
Markova OS — Python Tenant-Scoped AsyncPG Context Manager (P0-DB-004 / F-04 / ADR-03)
Safely sets transaction-local `app.current_tenant` (`is_local=true`) compatible with
PostgreSQL `FORCE ROW LEVEL SECURITY` and Supabase Supavisor Transaction Pooler (:6543).
"""

import uuid
from contextlib import asynccontextmanager


@asynccontextmanager
async def tenant_connection(db_pool, company_id: str):
    """Acquire connection, begin transaction, bind `app.current_tenant` locally, and commit/rollback cleanly."""
    if not company_id:
        raise ValueError("tenant_connection: company_id is required")
    normalized = str(uuid.UUID(str(company_id).strip()))

    async with db_pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute("SELECT set_config('app.current_tenant', $1, true)", normalized)
            yield conn
