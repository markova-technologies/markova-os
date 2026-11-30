"""
DistributedSemanticCache — Agent-Scoped Redis Hot Tier + pgvector Similarity Tier (P0-AI-019 / F-19)
────────────────────────────────────────────────────────────────────────────────────────────────────
SECURITY:
  - Strictly partitions cache keys by `(company_id, agent_id, prompt_version_hash, prompt_hash)`
    so Internal HR/Finance agents NEVER leak responses to Public Sales agents within the same company.
  - Enforces transaction-local `app.current_tenant` (`FORCE RLS` compatible).
"""
import hashlib
import json
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional, Tuple

import asyncpg
import redis.asyncio as aioredis
import structlog

from tenant_db import tenant_connection

logger = structlog.get_logger()


class DistributedSemanticCache:
    def __init__(
        self,
        redis_client: aioredis.Redis,
        db_pool: asyncpg.Pool,
        similarity_threshold: float = 0.92,
        hot_ttl_seconds: int = 1800,
        cold_ttl_hours: int = 24,
    ):
        self._redis = redis_client
        self._pool = db_pool
        self.threshold = similarity_threshold
        self._hot_ttl = hot_ttl_seconds
        self._cold_ttl_hours = cold_ttl_hours

    @staticmethod
    def compute_prompt_version_hash(system_prompt: str) -> str:
        return hashlib.sha256((system_prompt or "").encode("utf-8")).hexdigest()[:32]

    def _prompt_hash(
        self,
        text: str,
        company_id: str = "",
        agent_id: str = "",
        prompt_version_hash: str = "",
    ) -> str:
        combined = f"{company_id}:{agent_id}:{prompt_version_hash}:{text}".encode("utf-8")
        return hashlib.sha256(combined).hexdigest()

    async def get(
        self,
        embedding: list[float],
        company_id: str,
        prompt_text: str = "",
        agent_id: Optional[str] = None,
        prompt_version_hash: str = "",
    ) -> Optional[Tuple[str, float]]:
        # Refuse unscoped lookup without company_id and agent_id to prevent cross-agent bleed (F-19)
        if not company_id or not agent_id:
            return None
        aid = str(agent_id)
        cid = str(company_id)

        if prompt_text and self._redis:
            try:
                p_hash = self._prompt_hash(prompt_text, cid, aid, prompt_version_hash)
                cache_key = f"sc:{cid}:{aid}:{p_hash}"
                hit = await self._redis.get(cache_key)
                if hit:
                    logger.info("semantic_cache_tier1_hit", company_id=cid, agent_id=aid)
                    return json.loads(hit)["response"], 1.0
            except Exception as e:
                logger.warning("semantic_cache_redis_read_skipped", error=str(e))

        if self._pool and embedding:
            try:
                vector_str = f"[{','.join(map(str, embedding))}]"
                async with tenant_connection(self._pool, cid) as conn:
                    row = await conn.fetchrow(
                        """
                        SELECT response_text,
                               1 - (embedding <=> $1::vector) AS similarity
                        FROM semantic_response_cache
                        WHERE company_id = $2
                          AND agent_id = $3
                          AND prompt_version_hash = $4
                          AND expires_at > NOW()
                        ORDER BY embedding <=> $1::vector
                        LIMIT 1
                        """,
                        vector_str,
                        uuid.UUID(cid),
                        uuid.UUID(aid),
                        prompt_version_hash,
                    )
                if row and row["similarity"] >= self.threshold:
                    logger.info(
                        "semantic_cache_tier2_hit",
                        similarity=row["similarity"],
                        company_id=cid,
                        agent_id=aid,
                    )
                    if prompt_text and self._redis:
                        await self._promote_to_hot(cid, aid, prompt_version_hash, prompt_text, row["response_text"])
                    return row["response_text"], row["similarity"]
            except Exception as e:
                logger.warning("semantic_cache_pgvector_read_skipped", error=str(e))

        return None

    async def set(
        self,
        embedding: list[float],
        response: str,
        company_id: str,
        prompt_text: str = "",
        agent_id: Optional[str] = None,
        prompt_version_hash: str = "",
    ) -> None:
        if not embedding or not response or not company_id or not agent_id:
            return
        if not prompt_text or not prompt_text.strip():
            return

        cid = str(company_id)
        aid = str(agent_id)
        p_hash = self._prompt_hash(prompt_text, cid, aid, prompt_version_hash)

        if self._pool:
            try:
                vector_str = f"[{','.join(map(str, embedding))}]"
                expires_at = datetime.now(timezone.utc) + timedelta(hours=self._cold_ttl_hours)
                async with tenant_connection(self._pool, cid) as conn:
                    await conn.execute(
                        """
                        INSERT INTO semantic_response_cache
                            (company_id, agent_id, prompt_version_hash, prompt_hash, embedding, response_text, expires_at)
                        VALUES ($1, $2, $3, $4, $5::vector, $6, $7)
                        ON CONFLICT (company_id, COALESCE(agent_id, '00000000-0000-0000-0000-000000000000'::uuid), prompt_version_hash, prompt_hash)
                        DO UPDATE SET
                            response_text = EXCLUDED.response_text,
                            expires_at = EXCLUDED.expires_at,
                            hit_count = semantic_response_cache.hit_count + 1
                        """,
                        uuid.UUID(cid),
                        uuid.UUID(aid),
                        prompt_version_hash,
                        p_hash,
                        vector_str,
                        response,
                        expires_at,
                    )
                logger.info("semantic_cache_written_pgvector", company_id=cid, agent_id=aid)
            except Exception as e:
                logger.warning("semantic_cache_pgvector_write_skipped", error=str(e))

        if prompt_text and self._redis:
            await self._promote_to_hot(cid, aid, prompt_version_hash, prompt_text, response)

    async def _promote_to_hot(
        self,
        company_id: str,
        agent_id: str,
        prompt_version_hash: str,
        prompt_text: str,
        response: str,
    ):
        try:
            p_hash = self._prompt_hash(prompt_text, company_id, agent_id, prompt_version_hash)
            cache_key = f"sc:{company_id}:{agent_id}:{p_hash}"
            await self._redis.setex(
                cache_key,
                self._hot_ttl,
                json.dumps({"response": response, "ts": time.time()}),
            )
        except Exception as e:
            logger.warning("semantic_cache_redis_hot_write_skipped", error=str(e))
