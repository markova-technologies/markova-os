-- Migration 027: pgvector HNSW Cosine Index & Amharic-Safe `simple` Lexical GIN Index (P0-RAG-017 / F-24)
-- NOTE: Executed via `scripts/migrate.py` in autocommit mode over direct PostgreSQL :5432 because
--       `CREATE INDEX CONCURRENTLY` cannot run inside a transaction block.

ALTER TABLE public.knowledge_chunks ADD COLUMN IF NOT EXISTS embedding_model VARCHAR(64) NOT NULL DEFAULT 'text-embedding-3-small';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_knowledge_chunks_embedding_hnsw
    ON public.knowledge_chunks
    USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_knowledge_chunks_tsv_simple_gin
    ON public.knowledge_chunks
    USING gin (to_tsvector('simple', COALESCE(content, '')));

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_agent_tools_agent_tool
    ON public.agent_tools (agent_id, tool_id);
