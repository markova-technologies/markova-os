"""
Markova OS — Hardened Knowledge & Hybrid pgvector RAG Service (P0-RAG-017 / P0-RAG-018 / P0-DB-004)
──────────────────────────────────────────────────────────────────────────────────────────────────
- Fail-closed startup validation of SERVICE_AUTH_SECRET (zero fail-open auth paths).
- Accepts signed internal requests via `x-gateway-sig` OR `x-service-auth` (60s replay window).
- Real PDF/DOCX/XLSX extraction via `parsers.py` in worker threads (`asyncio.to_thread`).
- Single vector store: PostgreSQL 15 `pgvector` HNSW + `simple` `tsvector` RRF Hybrid Search (Qdrant removed).
- Sets transaction-local `app.current_tenant` (`is_local=true`) on every DB query (`FORCE RLS` compatible).
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import re
import time
import uuid
from contextlib import asynccontextmanager
from typing import List, Optional

import asyncpg
import structlog
from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from embeddings import (
    DEFAULT_MODEL,
    close_embedding_client,
    embed_text_async,
    embed_texts_async,
    embedding_backend,
    vector_literal,
)
from parsers import (
    ALLOWED_EXTENSIONS,
    MAX_UPLOAD_BYTES,
    DocumentParseError,
    extract_and_chunk,
)

logger = structlog.get_logger()

BANNED_SECRETS = frozenset({
    "markova-service-auth-secret-change-in-prod",
    "changeme",
    "dev-secret",
    "secret",
    "mk_stream_sec",
    "mk_whsec_default",
})


def _get_service_secrets() -> List[str]:
    primary = (os.getenv("SERVICE_AUTH_SECRET") or "").strip()
    if not primary or len(primary) < 32 or primary in BANNED_SECRETS:
        raise RuntimeError(
            "FATAL [P0-RAG-018]: SERVICE_AUTH_SECRET must be set (>= 32 chars, non-default)."
        )
    secrets = [primary]
    prev = (os.getenv("SERVICE_AUTH_SECRET_PREVIOUS") or "").strip()
    if prev and len(prev) >= 32 and prev not in BANNED_SECRETS:
        secrets.append(prev)
    return secrets


DATABASE_URL = os.getenv("DATABASE_URL")
if not DATABASE_URL:
    raise RuntimeError("DATABASE_URL must be set in the environment.")
DATABASE_URL = DATABASE_URL.replace("?pgbouncer=true&", "?").replace("&pgbouncer=true", "").replace("?pgbouncer=true", "")

# Fail-closed startup secret check
_get_service_secrets()

UPLOAD_DIR = os.getenv("UPLOAD_DIR", "/tmp/markova-uploads")
os.makedirs(UPLOAD_DIR, exist_ok=True)

_db_pool: Optional[asyncpg.Pool] = None
_embedding_queue: asyncio.Queue = asyncio.Queue()


@asynccontextmanager
async def tenant_conn(company_id: str):
    """Acquire connection in a transaction with `app.current_tenant` set locally (FORCE RLS + :6543 safe)."""
    if not _db_pool:
        raise HTTPException(status_code=503, detail="Database pool not ready")
    cid = str(uuid.UUID(str(company_id).strip()))
    async with _db_pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute("SELECT set_config('app.current_tenant', $1, true)", cid)
            yield conn


async def init_db_pool_async():
    global _db_pool
    is_pooler = ":6543" in DATABASE_URL or ":6432" in DATABASE_URL or "pooler" in DATABASE_URL or "pgbouncer" in DATABASE_URL
    pool_kwargs = {
        "min_size": 2,
        "max_size": int(os.getenv("DB_POOL_MAX_SIZE", "6")),
        "command_timeout": 30,
    }
    if is_pooler:
        pool_kwargs["statement_cache_size"] = 0

    for attempt in range(15):
        try:
            _db_pool = await asyncpg.create_pool(DATABASE_URL, **pool_kwargs)
            logger.info("knowledge_service_asyncpg_pool_ready", pooler=is_pooler)
            return
        except Exception as e:
            logger.error("db_pool_init_failed", attempt=attempt + 1, error=str(e))
            await asyncio.sleep(2)
    raise RuntimeError("Could not initialize asyncpg pool after 15 attempts")


async def embedding_worker_loop():
    """Async background coroutine: batches & embeds queued chunks without blocking the event loop."""
    while True:
        try:
            first_job = await asyncio.wait_for(_embedding_queue.get(), timeout=30)
            batch = [first_job]
            while len(batch) < 32 and not _embedding_queue.empty():
                batch.append(_embedding_queue.get_nowait())

            embeddings = await embed_texts_async([j["content"] for j in batch])
            for job, vec in zip(batch, embeddings):
                try:
                    async with tenant_conn(job["company_id"]) as conn:
                        await conn.execute(
                            "UPDATE knowledge_chunks SET embedding = $1::vector WHERE id = $2 AND company_id = $3",
                            vector_literal(vec),
                            job["chunk_id"],
                            uuid.UUID(str(job["company_id"])),
                        )
                except Exception as e:
                    logger.error("write_embedding_failed", error=str(e))
        except asyncio.TimeoutError:
            continue
        except asyncio.CancelledError:
            break
        except Exception as e:
            logger.error("embedding_worker_error", error=str(e))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await init_db_pool_async()
    worker_task = asyncio.create_task(embedding_worker_loop())
    try:
        yield
    finally:
        worker_task.cancel()
        await close_embedding_client()
        if _db_pool:
            await _db_pool.close()


app = FastAPI(title="Markova Knowledge Service", lifespan=lifespan)

default_knowledge_origins = [
    "https://app.markova.tech",
    "https://markova.tech",
    "https://admin.markova.tech",
    "http://localhost:5173",
    "http://localhost:3000",
    "http://localhost:8000",
]
env_know_origins = os.getenv("ALLOWED_ORIGINS", "")
allowed_know_origins = [o.strip() for o in env_know_origins.split(",") if o.strip()] if env_know_origins else default_knowledge_origins

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_know_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=[
        "Content-Type", "Authorization", "x-company-id", "x-tenant-id",
        "x-markova-env", "x-service-auth", "x-gateway-sig", "x-gateway-timestamp",
        "x-request-id", "Accept", "Origin", "Idempotency-Key",
    ],
    expose_headers=["x-request-id", "Idempotency-Key"],
)


def _verify_internal_auth(request: Request, company_id: str) -> None:
    """
    Fail-closed verification (P0-RAG-018 / F-18):
    Accepts either valid `x-gateway-sig` (`{cid}:{uid}:{ts}`) OR `x-service-auth` (`Service {svc}:{ts}:{sig}`)
    within a strict 60-second replay window.
    """
    secrets = _get_service_secrets()
    now_ms = int(time.time() * 1000)

    # Path 1: API Gateway / Orchestrator signed tenant context (`x-gateway-sig`)
    gateway_sig = request.headers.get("x-gateway-sig", "").strip()
    gateway_ts = request.headers.get("x-gateway-timestamp", "").strip()
    if gateway_sig and gateway_ts:
        try:
            ts_ms = int(gateway_ts)
        except ValueError as exc:
            raise HTTPException(status_code=401, detail="Invalid gateway timestamp format") from exc
        if abs(now_ms - ts_ms) > 60_000:
            raise HTTPException(status_code=401, detail="Gateway timestamp expired")
        user_id = request.headers.get("x-user-id", "")
        expected_payload = f"{company_id}:{user_id}:{gateway_ts}".encode("utf-8")
        if any(
            hmac.compare_digest(
                hmac.new(sec.encode("utf-8"), expected_payload, hashlib.sha256).hexdigest(),
                gateway_sig,
            )
            for sec in secrets
        ):
            return
        raise HTTPException(status_code=401, detail="Invalid internal gateway signature")

    # Path 2: Internal service-to-service header (`x-service-auth: Service name:ts:sig`)
    svc_auth = request.headers.get("x-service-auth", "").strip()
    if svc_auth.startswith("Service "):
        parts = svc_auth[len("Service "):].split(":")
        if len(parts) == 3:
            svc_name, ts_str, provided_sig = parts
            try:
                ts_ms = int(ts_str)
            except ValueError as exc:
                raise HTTPException(status_code=401, detail="Invalid service auth timestamp") from exc
            if abs(now_ms - ts_ms) > 60_000:
                raise HTTPException(status_code=401, detail="Service auth timestamp expired")
            payload = f"{svc_name}:{ts_str}".encode("utf-8")
            if any(
                hmac.compare_digest(
                    hmac.new(sec.encode("utf-8"), payload, hashlib.sha256).hexdigest(),
                    provided_sig,
                )
                for sec in secrets
            ):
                return
        raise HTTPException(status_code=401, detail="Invalid service authentication signature")

    raise HTTPException(status_code=401, detail="Missing internal authentication signature")


def company_id_from_headers(
    x_company_id: Optional[str] = None,
    x_tenant_id: Optional[str] = None,
    request: Optional[Request] = None,
) -> str:
    cid = (x_company_id or x_tenant_id or "").strip()
    if not cid:
        raise HTTPException(status_code=400, detail="X-Company-ID or X-Tenant-ID header is required")
    try:
        normalized = str(uuid.UUID(cid))
    except (ValueError, AttributeError) as exc:
        raise HTTPException(status_code=400, detail="Invalid company ID format; must be a valid UUID") from exc

    if request is None:
        raise HTTPException(status_code=401, detail="Internal request context required")
    _verify_internal_auth(request, normalized)
    return normalized


def audit_user_id(x_user_id: Optional[str]) -> Optional[str]:
    if not x_user_id:
        return None
    if re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", x_user_id, flags=re.I):
        return x_user_id
    return None


class SourceCreate(BaseModel):
    name: str
    type: str
    config: Optional[dict] = None


@app.post("/api/knowledge/sources")
async def create_source(
    source: SourceCreate,
    request: Request,
    x_company_id: Optional[str] = Header(None),
    x_tenant_id: Optional[str] = Header(None),
    x_user_id: Optional[str] = Header(None),
):
    cid = company_id_from_headers(x_company_id, x_tenant_id, request=request)
    user_id = audit_user_id(x_user_id)

    try:
        async with tenant_conn(cid) as conn:
            new_source = await conn.fetchrow(
                """INSERT INTO knowledge_sources (company_id, type, name, status, config)
                   VALUES ($1, $2, $3, 'active', $4)
                   RETURNING id, company_id, type, name, status, config, created_at""",
                uuid.UUID(cid), source.type, source.name, json.dumps(source.config or {}),
            )
            await conn.execute(
                """INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id)
                   VALUES ($1, $2, $3, $4, $5)""",
                uuid.UUID(cid),
                uuid.UUID(user_id) if user_id else None,
                "KNOWLEDGE_SOURCE_CREATED",
                "knowledge_source",
                new_source["id"],
            )
            return dict(new_source)
    except HTTPException:
        raise
    except Exception as e:
        logger.error("create_source_error", error=str(e))
        raise HTTPException(status_code=500, detail="Internal server error")


@app.get("/api/knowledge/sources")
async def list_sources(
    request: Request,
    x_company_id: Optional[str] = Header(None),
    x_tenant_id: Optional[str] = Header(None),
):
    cid = company_id_from_headers(x_company_id, x_tenant_id, request=request)
    try:
        async with tenant_conn(cid) as conn:
            sources = await conn.fetch(
                "SELECT id, type, name, status, config, created_at FROM knowledge_sources WHERE company_id = $1 ORDER BY name ASC",
                uuid.UUID(cid),
            )
            return [dict(s) for s in sources]
    except HTTPException:
        raise
    except Exception as e:
        logger.error("list_sources_error", error=str(e))
        raise HTTPException(status_code=500, detail="Internal server error")


async def _store_document(source_id: str, file: UploadFile, cid: str):
    raw_ext = os.path.splitext(file.filename or "")[1].lower()
    if raw_ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=415,
            detail=f"File type '{raw_ext}' is not supported. Permitted: {sorted(ALLOWED_EXTENSIONS)}",
        )

    content = await file.read()
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"File size {len(content):,} bytes exceeds the 25 MB limit.",
        )

    # Extract & chunk in worker thread so 25 MB PDF/DOCX/XLSX parsing never stalls event loop (P0-RAG-017)
    try:
        chunks = await asyncio.to_thread(extract_and_chunk, content, raw_ext)
    except DocumentParseError as parse_err:
        raise HTTPException(status_code=parse_err.status_code, detail=str(parse_err)) from parse_err

    safe_filename = os.path.basename(file.filename or "unnamed").replace("..", "").replace("/", "").replace("\\", "")

    try:
        # Embed first batch eagerly so newly uploaded documents are searchable immediately
        vectors = await embed_texts_async(chunks)

        async with tenant_conn(cid) as conn:
            row = await conn.fetchrow(
                "SELECT id FROM knowledge_sources WHERE id = $1 AND company_id = $2",
                uuid.UUID(source_id), uuid.UUID(cid),
            )
            if not row:
                raise HTTPException(status_code=404, detail="Knowledge source not found or not owned by company")

            unique_filename = f"{source_id}_{int(time.time())}_{uuid.uuid4().hex[:8]}{raw_ext}"
            file_path = os.path.join(UPLOAD_DIR, unique_filename)
            await asyncio.to_thread(lambda: open(file_path, "wb").write(content))

            document = await conn.fetchrow(
                """INSERT INTO knowledge_documents (source_id, file_name, file_path, file_size, status)
                   VALUES ($1, $2, $3, $4, 'ready')
                   RETURNING id, source_id, file_name, file_path, file_size, status, created_at""",
                uuid.UUID(source_id), safe_filename, file_path, len(content),
            )

            for piece, vec in zip(chunks, vectors):
                await conn.execute(
                    """INSERT INTO knowledge_chunks (document_id, content, company_id, embedding)
                       VALUES ($1, $2, $3, $4::vector)""",
                    document["id"], piece, uuid.UUID(cid), vector_literal(vec),
                )

            result = dict(document)
            result["chunks_indexed"] = len(chunks)
            result["embedding_model"] = DEFAULT_MODEL
            return result
    except HTTPException:
        raise
    except Exception as e:
        logger.error("upload_document_error", error=str(e))
        raise HTTPException(status_code=500, detail="Internal server error")


@app.post("/api/knowledge/upload")
async def upload_document(
    request: Request,
    source_id: str = Form(...),
    file: UploadFile = File(...),
    x_company_id: Optional[str] = Header(None),
    x_tenant_id: Optional[str] = Header(None),
):
    return await _store_document(source_id, file, company_id_from_headers(x_company_id, x_tenant_id, request=request))


@app.post("/api/knowledge/sources/{source_id}/documents")
async def upload_document_for_source(
    source_id: str,
    request: Request,
    file: UploadFile = File(...),
    x_company_id: Optional[str] = Header(None),
    x_tenant_id: Optional[str] = Header(None),
):
    return await _store_document(source_id, file, company_id_from_headers(x_company_id, x_tenant_id, request=request))


@app.get("/api/knowledge/sources/{source_id}/documents")
async def list_documents(
    source_id: str,
    request: Request,
    x_company_id: Optional[str] = Header(None),
    x_tenant_id: Optional[str] = Header(None),
):
    cid = company_id_from_headers(x_company_id, x_tenant_id, request=request)
    try:
        async with tenant_conn(cid) as conn:
            row = await conn.fetchrow(
                "SELECT id FROM knowledge_sources WHERE id = $1 AND company_id = $2",
                uuid.UUID(source_id), uuid.UUID(cid),
            )
            if not row:
                raise HTTPException(status_code=404, detail="Knowledge source not found or not owned by company")
            documents = await conn.fetch(
                "SELECT id, file_name, file_size, status, created_at FROM knowledge_documents WHERE source_id = $1 ORDER BY created_at DESC",
                uuid.UUID(source_id),
            )
            return [dict(d) for d in documents]
    except HTTPException:
        raise
    except Exception as e:
        logger.error("list_documents_error", error=str(e))
        raise HTTPException(status_code=500, detail="Internal server error")


class SearchRequest(BaseModel):
    query: str
    limit: Optional[int] = 5
    agent_id: Optional[str] = None


@app.post("/api/knowledge/search")
async def search_knowledge(
    body: SearchRequest,
    request: Request,
    x_company_id: Optional[str] = Header(None),
    x_tenant_id: Optional[str] = Header(None),
):
    """
    Hybrid pgvector HNSW + PostgreSQL `simple` tsvector Reciprocal Rank Fusion (RRF) search (ADR-08).
    Strictly isolated via FORCE RLS `app.current_tenant` + optional `agent_knowledge_sources` join.
    """
    cid = company_id_from_headers(x_company_id, x_tenant_id, request=request)
    q = (body.query or "").strip()
    if not q:
        raise HTTPException(status_code=400, detail="query is required")

    limit = max(1, min(body.limit or 5, 20))
    agent_uuid = None
    if body.agent_id:
        try:
            agent_uuid = uuid.UUID(body.agent_id.strip())
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid agent_id UUID") from exc

    qvec = vector_literal(await embed_text_async(q))

    try:
        async with tenant_conn(cid) as conn:
            if agent_uuid:
                agent_filter_join = "JOIN agent_knowledge_sources aks ON aks.source_id = ks.id AND aks.agent_id = $4"
                params = [qvec, uuid.UUID(cid), q, agent_uuid, limit]
                limit_param = "$5"
            else:
                agent_filter_join = ""
                params = [qvec, uuid.UUID(cid), q, limit]
                limit_param = "$4"

            # Reciprocal Rank Fusion combining pgvector cosine similarity + Ge'ez/English `simple` lexical search
            sql = f"""
            WITH vec_hits AS (
                SELECT kc.id AS chunk_id, kc.content, kd.file_name,
                       ks.id AS source_id, ks.name AS source_name,
                       (1 - (kc.embedding <=> $1::vector)) AS vec_score,
                       ROW_NUMBER() OVER (ORDER BY kc.embedding <=> $1::vector) AS vec_rank
                FROM knowledge_chunks kc
                JOIN knowledge_documents kd ON kd.id = kc.document_id
                JOIN knowledge_sources ks ON ks.id = kd.source_id
                {agent_filter_join}
                WHERE ks.company_id = $2
                  AND kc.company_id = $2
                  AND kc.embedding IS NOT NULL
                ORDER BY kc.embedding <=> $1::vector
                LIMIT 25
            ),
            lex_hits AS (
                SELECT kc.id AS chunk_id, kc.content, kd.file_name,
                       ks.id AS source_id, ks.name AS source_name,
                       ts_rank_cd(to_tsvector('simple', kc.content), plainto_tsquery('simple', $3)) AS lex_score,
                       ROW_NUMBER() OVER (
                           ORDER BY ts_rank_cd(to_tsvector('simple', kc.content), plainto_tsquery('simple', $3)) DESC
                       ) AS lex_rank
                FROM knowledge_chunks kc
                JOIN knowledge_documents kd ON kd.id = kc.document_id
                JOIN knowledge_sources ks ON ks.id = kd.source_id
                {agent_filter_join}
                WHERE ks.company_id = $2
                  AND kc.company_id = $2
                  AND (
                      to_tsvector('simple', kc.content) @@ plainto_tsquery('simple', $3)
                      OR kc.content ILIKE '%' || $3 || '%'
                  )
                LIMIT 25
            )
            SELECT
                COALESCE(v.chunk_id, l.chunk_id) AS chunk_id,
                COALESCE(v.content, l.content) AS content,
                COALESCE(v.file_name, l.file_name) AS file_name,
                COALESCE(v.source_id, l.source_id) AS source_id,
                COALESCE(v.source_name, l.source_name) AS source_name,
                (
                    COALESCE(1.0 / (60.0 + v.vec_rank), 0.0) +
                    COALESCE(1.0 / (60.0 + l.lex_rank), 0.0)
                )::float AS score
            FROM vec_hits v
            FULL OUTER JOIN lex_hits l ON v.chunk_id = l.chunk_id
            ORDER BY score DESC
            LIMIT {limit_param}
            """
            db_rows = await conn.fetch(sql, *params)
            rows = [dict(r) for r in db_rows]

        return {
            "query": q,
            "tenant_id": cid,
            "backend": embedding_backend(),
            "mode": "hybrid_pgvector_rrf",
            "results": rows,
            "isolation": "force_rls_enforced",
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error("search_error", error=str(e))
        raise HTTPException(status_code=500, detail="Internal server error")


class SeedRequest(BaseModel):
    template: Optional[str] = "gm_furniture"
    source_name: Optional[str] = "Sample Knowledge Base (GM Furniture)"


SAFE_TEMPLATE_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")


@app.post("/api/knowledge/seed")
async def seed_knowledge_base(
    request: Request,
    payload: SeedRequest = SeedRequest(),
    x_company_id: Optional[str] = Header(None, alias="x-company-id"),
    x_tenant_id: Optional[str] = Header(None, alias="x-tenant-id"),
    x_user_id: Optional[str] = Header(None, alias="x-user-id"),
):
    cid = company_id_from_headers(x_company_id, x_tenant_id, request=request)
    if not payload.template or not SAFE_TEMPLATE_RE.match(payload.template):
        raise HTTPException(status_code=400, detail="Invalid template identifier.")

    seed_dir = os.path.realpath(os.path.join(os.path.dirname(__file__), "seed_data"))
    template_file = os.path.realpath(os.path.join(seed_dir, f"{payload.template}.json"))
    if not template_file.startswith(seed_dir + os.sep) or not os.path.isfile(template_file):
        raise HTTPException(status_code=404, detail=f"Seed template '{payload.template}' not found.")

    with open(template_file, "r", encoding="utf-8") as f:
        raw_data = json.load(f)

    passages: List[str] = []
    company = raw_data.get("company", {})
    if company:
        passages.append(
            f"Company: {company.get('name')} ({company.get('name_amharic')})\n"
            f"Description: {company.get('description')}\n"
            f"Factory Location: {company.get('factory')}\n"
            f"Working Hours: {company.get('working_hours')}\n"
            f"Warranty: {company.get('warranty')}\n"
            f"Custom Orders: {company.get('custom_orders')}\n"
            f"Payment Methods: {', '.join(company.get('payment_methods', []))}"
        )
    for sr in raw_data.get("showrooms", []):
        passages.append(
            f"Showroom: {sr.get('name')} ({sr.get('name_amharic')})\n"
            f"Location: {sr.get('location')} ({sr.get('location_amharic')})\n"
            f"Phone: {sr.get('phone')}\n"
            f"Hours: {sr.get('working_hours')}"
        )
    for cat in raw_data.get("categories", []):
        cat_name = cat.get("name", "Product Category")
        for item in cat.get("items", []):
            passages.append(
                f"Product: {item.get('name')} ({item.get('name_amharic')})\n"
                f"Category: {cat_name}\n"
                f"Price: {item.get('price_etb')} ETB\n"
                f"Material: {item.get('material', 'Standard')}\n"
                f"Dimensions: {item.get('dimensions', 'Standard')}\n"
                f"Description: {item.get('description')}"
            )

    clean_passages = [p.strip() for p in passages if p.strip()]
    vectors = await embed_texts_async(clean_passages)

    async with tenant_conn(cid) as conn:
        source = await conn.fetchrow(
            """INSERT INTO knowledge_sources (company_id, type, name, status, config)
               VALUES ($1, 'template_seed', $2, 'ready', $3)
               RETURNING id, name, type, status""",
            uuid.UUID(cid), payload.source_name, json.dumps({"template": payload.template}),
        )
        doc = await conn.fetchrow(
            """INSERT INTO knowledge_documents (source_id, file_name, file_path, file_size, status)
               VALUES ($1, $2, $3, $4, 'ready')
               RETURNING id""",
            source["id"], f"{payload.template}.json", template_file, os.path.getsize(template_file),
        )
        for piece, vec in zip(clean_passages, vectors):
            await conn.execute(
                """INSERT INTO knowledge_chunks (document_id, content, company_id, embedding)
                   VALUES ($1, $2, $3, $4::vector)""",
                doc["id"], piece, uuid.UUID(cid), vector_literal(vec),
            )

    return {
        "status": "success",
        "source_id": str(source["id"]),
        "document_id": str(doc["id"]),
        "source_name": payload.source_name,
        "template": payload.template,
        "chunks_indexed": len(clean_passages),
        "message": f"Successfully seeded {len(clean_passages)} knowledge chunks for tenant {cid}",
    }


@app.get("/health")
def health():
    return {"status": "OK", "service": "knowledge-service", "embedding_backend": embedding_backend()}
