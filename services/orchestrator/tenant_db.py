"""
Markova OS — Python Tenant-Scoped AsyncPG Context Manager & RLS Pool Wrapper (P0-DB-004 / F-04 / ADR-03)
Safely sets transaction-local `app.current_tenant` (`is_local=true`) compatible with
PostgreSQL `FORCE ROW LEVEL SECURITY` and PgBouncer (:6432) / Supabase Supavisor (:6543).
"""

import uuid
from contextlib import asynccontextmanager
from contextvars import ContextVar
from typing import Optional

current_tenant_var: ContextVar[Optional[str]] = ContextVar("markova_current_tenant", default=None)


def set_current_tenant(company_id: Optional[str]):
    if not company_id:
        return current_tenant_var.set(None)
    try:
        normalized = str(uuid.UUID(str(company_id).strip()))
        return current_tenant_var.set(normalized)
    except (ValueError, AttributeError):
        return current_tenant_var.set(None)


@asynccontextmanager
async def tenant_connection(db_pool, company_id: str):
    """Acquire connection, begin transaction, bind `app.current_tenant` locally, and commit/rollback cleanly."""
    if not company_id:
        raise ValueError("tenant_connection: company_id is required")
    normalized = str(uuid.UUID(str(company_id).strip()))
    raw = getattr(db_pool, "_raw_pool", db_pool)

    async with raw.acquire() as conn:
        async with conn.transaction():
            await conn.execute("SELECT set_config('app.current_tenant', $1, true)", normalized)
            yield conn


class RlsAsyncpgPool:
    """
    Transparent wrapper around `asyncpg.Pool` that automatically executes direct
    `fetch`, `fetchrow`, `fetchval`, and `execute` calls inside a transaction with
    `app.current_tenant` bound whenever `current_tenant_var` is set in the task context.
    """

    def __init__(self, raw_pool):
        self._raw_pool = raw_pool

    async def _run_scoped(self, method_name: str, query: str, *args, **kwargs):
        tid = current_tenant_var.get()
        trimmed = (query or "").lstrip().upper()
        bypass = (
            not tid
            or trimmed.startswith(("CREATE ", "ALTER ", "DROP ", "SELECT SET_CONFIG"))
            or "TELEPHONY_RESOLVE_INBOUND_DID" in trimmed
        )
        if bypass:
            fn = getattr(self._raw_pool, method_name)
            return await fn(query, *args, **kwargs)

        async with self._raw_pool.acquire() as conn:
            async with conn.transaction():
                await conn.execute("SELECT set_config('app.current_tenant', $1, true)", tid)
                fn = getattr(conn, method_name)
                return await fn(query, *args, **kwargs)

    async def fetch(self, query: str, *args, **kwargs):
        return await self._run_scoped("fetch", query, *args, **kwargs)

    async def fetchrow(self, query: str, *args, **kwargs):
        return await self._run_scoped("fetchrow", query, *args, **kwargs)

    async def fetchval(self, query: str, *args, **kwargs):
        return await self._run_scoped("fetchval", query, *args, **kwargs)

    async def execute(self, query: str, *args, **kwargs):
        return await self._run_scoped("execute", query, *args, **kwargs)

    def acquire(self, *args, **kwargs):
        return self._raw_pool.acquire(*args, **kwargs)

    async def close(self):
        return await self._raw_pool.close()

    def __getattr__(self, name):
        return getattr(self._raw_pool, name)
