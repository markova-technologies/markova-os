import os
import uuid
from typing import Optional
import httpx
from core.ports.knowledge_port import KnowledgePort
from internal_auth import build_internal_headers

KNOWLEDGE_SERVICE_URL = os.getenv("KNOWLEDGE_SERVICE_URL", "http://knowledge-service:5006")


class KnowledgeAdapter(KnowledgePort):
    def __init__(self, db_pool):
        self.db_pool = db_pool
        self._http_client = httpx.AsyncClient(timeout=4.0)

    async def close(self):
        await self._http_client.aclose()

    async def query(
        self,
        company_id: str,
        query: str,
        limit: int = 3,
        agent_id: Optional[str] = None,
    ) -> str:
        if not company_id or not query:
            return ""

        try:
            from opentelemetry import trace
            tracer = trace.get_tracer("markova.orchestrator.knowledge")
            span_ctx = tracer.start_as_current_span("knowledge_query")
        except Exception:
            from contextlib import nullcontext
            span_ctx = nullcontext()

        with span_ctx as span:
            if span is not None:
                span.set_attribute("knowledge.company_id", company_id)
                span.set_attribute("knowledge.query_length", len(query))
            try:
                # P0-RAG-018: Always attach signed internal HMAC headers (x-service-auth + x-gateway-sig)
                headers = build_internal_headers(
                    service_name="orchestrator",
                    company_id=company_id,
                    user_id="orchestrator-voice",
                    agent_id=agent_id,
                )
                payload = {"query": query, "limit": limit}
                if agent_id:
                    payload["agent_id"] = str(agent_id)

                resp = await self._http_client.post(
                    f"{KNOWLEDGE_SERVICE_URL}/api/knowledge/search",
                    json=payload,
                    headers=headers,
                )
                if resp.status_code == 200:
                    data = resp.json()
                    results = data.get("results", [])
                    if results:
                        parts = [r["content"] for r in results if r.get("content")]
                        context = "\n\n---\n\n".join(parts)
                        if span is not None:
                            span.set_attribute("knowledge.chunks_found", len(results))
                        return context
                elif resp.status_code in (401, 403):
                    print(f"🚨 RAG auth rejected ({resp.status_code}) — check SERVICE_AUTH_SECRET parity!")
                if span is not None:
                    span.set_attribute("knowledge.chunks_found", 0)
            except Exception as e:
                if span is not None:
                    span.record_exception(e)
                print(f"⚠️ Knowledge service unavailable (degrading gracefully): {e}")
            return ""

    async def search_chunks(
        self,
        company_id: str,
        query: str,
        api_key: str,
        agent_id: Optional[str] = None,
    ) -> str:
        # P0-AI-019: Never send Groq keys (gsk_*) to OpenAI /v1/embeddings
        if not api_key or not api_key.startswith("sk-"):
            return ""
        try:
            embedding = await self._get_embedding("openai", "text-embedding-3-small", query, api_key)
            if not embedding:
                return ""

            vector_str = f"[{','.join(map(str, embedding))}]"

            async with self.db_pool.acquire() as conn:
                async with conn.transaction():
                    await conn.execute(
                        "SELECT set_config('app.current_tenant', $1, true)",
                        str(company_id),
                    )
                    if agent_id:
                        rows = await conn.fetch(
                            """
                            SELECT kc.content, 1 - (kc.embedding <=> $1::vector) AS similarity
                            FROM knowledge_chunks kc
                            JOIN knowledge_documents kd ON kd.id = kc.document_id
                            JOIN knowledge_sources ks ON ks.id = kd.source_id
                            JOIN agent_knowledge_sources aks ON aks.source_id = ks.id
                            WHERE kc.company_id = $2 AND aks.agent_id = $3
                            ORDER BY kc.embedding <=> $1::vector
                            LIMIT 3
                            """,
                            vector_str,
                            uuid.UUID(company_id),
                            uuid.UUID(agent_id),
                        )
                    else:
                        rows = await conn.fetch(
                            """
                            SELECT content, 1 - (embedding <=> $1::vector) AS similarity
                            FROM knowledge_chunks
                            WHERE company_id = $2
                            ORDER BY embedding <=> $1::vector
                            LIMIT 3
                            """,
                            vector_str,
                            uuid.UUID(company_id),
                        )

            context_chunks = [r["content"] for r in rows if r["similarity"] > 0.70]
            return "\n\n".join(context_chunks) if context_chunks else ""
        except Exception as e:
            print(f"⚠️ RAG Search Failed: {e}")
            return ""

    async def _get_embedding(self, provider: str, model_id: str, text: str, api_key: str) -> list[float]:
        if provider == "openai" and api_key and api_key.startswith("sk-"):
            resp = await self._http_client.post(
                "https://api.openai.com/v1/embeddings",
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json={"input": text, "model": model_id or "text-embedding-3-small"},
                timeout=10.0,
            )
            resp.raise_for_status()
            return resp.json()["data"][0]["embedding"]
        return []
