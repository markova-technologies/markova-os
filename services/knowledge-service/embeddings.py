"""
Markova OS — Async 1536-d Embedding Backends (P0-RAG-017 / F-17 / F-24 / ADR-08)
────────────────────────────────────────────────────────────────────────────────
- Standardizes Cloud SaaS exclusively on OpenAI `text-embedding-3-small` (native 1536-d, zero padding).
- Removes legacy zero-padded 1024-d Jina fallback (which caused cross-model cosine distortion).
- Uses non-blocking `httpx.AsyncClient(timeout=10.0)` with batching (never blocks FastAPI event loop).
- Retains deterministic offline `local_embed` fallback for isolated/air-gapped test profiles.
"""

from __future__ import annotations

import hashlib
import math
import os
import re
from typing import List, Optional

import httpx

DIM = 1536
DEFAULT_MODEL = os.getenv("EMBEDDING_MODEL", "text-embedding-3-small")
OPENAI_EMBEDDINGS_URL = os.getenv("OPENAI_EMBEDDINGS_URL", "https://api.openai.com/v1/embeddings")
_TOKEN_RE = re.compile(r"[a-z0-9\u1200-\u137F]+", re.I)

_shared_client: Optional[httpx.AsyncClient] = None


def _get_client() -> httpx.AsyncClient:
    global _shared_client
    if _shared_client is None or _shared_client.is_closed:
        _shared_client = httpx.AsyncClient(timeout=10.0)
    return _shared_client


async def close_embedding_client() -> None:
    global _shared_client
    if _shared_client is not None and not _shared_client.is_closed:
        await _shared_client.aclose()
        _shared_client = None


def _tokenize(text: str) -> List[str]:
    return _TOKEN_RE.findall((text or "").lower())


def local_embed(text: str, dim: int = DIM) -> List[float]:
    """Deterministic Amharic + English token-hash embedding for offline/mock CI environments."""
    vec = [0.0] * dim
    tokens = _tokenize(text)
    if not tokens:
        return vec
    for tok in tokens:
        h = hashlib.sha256(tok.encode("utf-8")).digest()
        for i in range(0, 16, 4):
            idx = int.from_bytes(h[i : i + 2], "big") % dim
            sign = 1.0 if h[i + 2] % 2 == 0 else -1.0
            weight = 1.0 + (h[i + 3] / 255.0)
            vec[idx] += sign * weight
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    return [v / norm for v in vec]


def _resolve_openai_key() -> Optional[str]:
    key = (os.getenv("EMBEDDING_API_KEY") or os.getenv("OPENAI_API_KEY") or "").strip()
    # Guard against accidental Groq key leak to OpenAI (F-19)
    if not key or key.startswith("gsk_"):
        return None
    return key


async def embed_texts_async(texts: List[str], model: str = DEFAULT_MODEL) -> List[List[float]]:
    """Batch-embed up to 64 passages asynchronously without blocking the FastAPI event loop."""
    if not texts:
        return []

    api_key = _resolve_openai_key()
    if not api_key:
        return [local_embed(t) for t in texts]

    results: List[List[float]] = []
    client = _get_client()
    batch_size = 64

    for i in range(0, len(texts), batch_size):
        batch = [(t or "")[:8000] for t in texts[i : i + batch_size]]
        try:
            resp = await client.post(
                OPENAI_EMBEDDINGS_URL,
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json={"input": batch, "model": model},
            )
            resp.raise_for_status()
            data = resp.json()["data"]
            data.sort(key=lambda item: item["index"])
            for item in data:
                vec = item["embedding"]
                if len(vec) != DIM:
                    raise ValueError(f"Expected {DIM}-d embedding, received {len(vec)}-d")
                results.append(vec)
        except Exception as exc:
            print(f"⚠️ Async OpenAI embedding batch failed, falling back to local_embed: {exc}")
            results.extend(local_embed(t) for t in batch)

    return results


async def embed_text_async(text: str, model: str = DEFAULT_MODEL) -> List[float]:
    vecs = await embed_texts_async([text], model=model)
    return vecs[0] if vecs else local_embed(text)


def vector_literal(vec: List[float]) -> str:
    return "[" + ",".join(f"{v:.8f}" for v in vec) + "]"


def embedding_backend() -> str:
    return f"openai:{DEFAULT_MODEL}" if _resolve_openai_key() else "local_hash_1536"
