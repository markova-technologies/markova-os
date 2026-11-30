"""
Markova OS — Pre-Call FinOps Quota & Spend Cutoff Guard (P0-DEF-021 / F-30 / ADR-13)
Prevents Denial-of-Wallet attacks by checking tenant spend ceilings in Valkey before
accepting outbound calls or AI inference sessions.
"""

import os
import uuid
import structlog
from tenant_db import tenant_connection

logger = structlog.get_logger()

MAX_CALL_DURATION_SEC = int(os.getenv("MAX_CALL_DURATION_SEC", "900"))
FINOPS_ENFORCE_HARD_CUTOFF = os.getenv("FINOPS_ENFORCE_HARD_CUTOFF", "true").lower() != "false"


async def check_tenant_spend_allowed(db_pool, redis_client, company_id: str) -> tuple[bool, str]:
    """
    Returns (allowed, reason).
    Compares monthly spent cents tracked in Valkey/DB against `companies.monthly_spend_cap_cents`.
    """
    if not company_id or not FINOPS_ENFORCE_HARD_CUTOFF:
        return True, "ok"

    cid = str(company_id)
    cap_cents = 10_000  # Default $100 cap
    spent_cents = 0

    try:
        if redis_client:
            cached_cap = await redis_client.get(f"tenant_budget:{cid}:cap_cents")
            cached_spent = await redis_client.get(f"tenant_budget:{cid}:spent_cents")
            if cached_cap is not None:
                cap_cents = int(cached_cap)
            if cached_spent is not None:
                spent_cents = int(cached_spent)
                if spent_cents >= cap_cents:
                    logger.warning("finops_spend_cap_exceeded", company_id=cid, spent_cents=spent_cents, cap_cents=cap_cents)
                    return False, f"Monthly AI spend ceiling reached ({spent_cents}/{cap_cents} cents)"
                return True, "ok"

        if db_pool:
            async with tenant_connection(db_pool, cid) as conn:
                row = await conn.fetchrow(
                    "SELECT COALESCE(monthly_spend_cap_cents, 10000) AS cap_cents FROM companies WHERE id = $1",
                    uuid.UUID(cid),
                )
                if row:
                    cap_cents = int(row["cap_cents"])
                usage = await conn.fetchrow(
                    """
                    SELECT COALESCE(SUM(call_minutes), 0) AS mins, COALESCE(SUM(llm_tokens), 0) AS tokens
                    FROM usage_metrics
                    WHERE company_id = $1 AND created_at >= date_trunc('month', NOW())
                    """,
                    uuid.UUID(cid),
                )
                if usage:
                    # Conservative blended unit cost estimate: 4 cents/min + 0.05 cents per 1k tokens
                    spent_cents = int(usage["mins"] * 4 + (usage["tokens"] / 1000.0) * 0.05)

            if redis_client:
                await redis_client.setex(f"tenant_budget:{cid}:cap_cents", 300, str(cap_cents))
                await redis_client.setex(f"tenant_budget:{cid}:spent_cents", 60, str(spent_cents))

        if spent_cents >= cap_cents:
            logger.warning("finops_spend_cap_exceeded", company_id=cid, spent_cents=spent_cents, cap_cents=cap_cents)
            return False, f"Monthly AI spend ceiling reached ({spent_cents}/{cap_cents} cents)"
        return True, "ok"
    except Exception as exc:
        logger.warning("finops_check_degraded", company_id=cid, error=str(exc))
        return True, "degraded_allow"


async def record_spend_cents(redis_client, company_id: str, delta_cents: int) -> None:
    if not redis_client or not company_id or delta_cents <= 0:
        return
    try:
        key = f"tenant_budget:{company_id}:spent_cents"
        await redis_client.incrby(key, int(delta_cents))
        await redis_client.expire(key, 3600)
    except Exception:
        pass
