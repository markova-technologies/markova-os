-- Migration 026: Agent-Scoped Semantic Cache Partitioning (P0-AI-019 / F-19)
-- Prevents cross-agent response leakage (e.g. Internal HR Agent -> Public Sales Agent within same tenant)

BEGIN;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'semantic_response_cache') THEN
        -- Clear un-partitioned legacy cache entries (ephemeral cache data only)
        TRUNCATE TABLE public.semantic_response_cache;

        ALTER TABLE public.semantic_response_cache
            ADD COLUMN IF NOT EXISTS agent_id UUID,
            ADD COLUMN IF NOT EXISTS prompt_version_hash VARCHAR(64) NOT NULL DEFAULT '';

        -- Drop legacy (company_id, prompt_hash) unique constraint if present and replace with agent-scoped key
        ALTER TABLE public.semantic_response_cache
            DROP CONSTRAINT IF EXISTS semantic_response_cache_company_id_prompt_hash_key;

        DROP INDEX IF EXISTS idx_semantic_cache_agent_lookup;
        CREATE UNIQUE INDEX idx_semantic_cache_agent_lookup
            ON public.semantic_response_cache (company_id, COALESCE(agent_id, '00000000-0000-0000-0000-000000000000'::uuid), prompt_version_hash, prompt_hash);

        ALTER TABLE public.semantic_response_cache ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.semantic_response_cache FORCE ROW LEVEL SECURITY;
    END IF;
END $$;

COMMIT;
