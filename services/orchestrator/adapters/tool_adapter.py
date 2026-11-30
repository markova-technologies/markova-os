"""
Markova OS — Signed HTTP ToolPort Adapter with Mandatory Per-Agent Authorization (P0-SEC-013 / F-13)
"""
import json
import os
import re
import uuid
from typing import Any, Dict, Optional

import httpx
import structlog

from core.ports.tool_port import ToolPort
from internal_auth import build_internal_headers
from tenant_db import tenant_connection

logger = structlog.get_logger()
TOOL_ENGINE_URL = os.getenv("TOOL_ENGINE_URL", "http://tool-engine:5004").rstrip("/")
MAX_TOOL_OUTPUT_CHARS = 4096


def sanitize_untrusted_tool_output(payload: Any) -> str:
    raw = json.dumps(payload, ensure_ascii=False) if not isinstance(payload, str) else payload
    raw = re.sub(r"</?\s*tool_call\s*>", "", raw, flags=re.IGNORECASE)
    raw = re.sub(r"</?\s*untrusted_knowledge_context\s*>", "", raw, flags=re.IGNORECASE)
    return raw[:MAX_TOOL_OUTPUT_CHARS]


class HttpToolAdapter(ToolPort):
    def __init__(self, db_pool):
        self.db_pool = db_pool
        self._client = httpx.AsyncClient(timeout=6.0)

    async def close(self):
        await self._client.aclose()

    async def execute_for_agent(
        self,
        company_id: str,
        agent_id: str,
        tool_id: str,
        parameters: Dict[str, Any],
        call_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        if not company_id or not agent_id or not tool_id:
            return {"status": "forbidden", "message": "Missing company, agent, or tool identity"}

        # Mandatory Per-Agent Authorization via INNER JOIN agent_tools (F-13)
        try:
            async with tenant_connection(self.db_pool, company_id) as conn:
                authorized = await conn.fetchrow(
                    """
                    SELECT t.id, t.name, t.webhook_url, t.method
                    FROM tools t
                    INNER JOIN agent_tools at ON at.tool_id = t.id
                    WHERE t.id = $1 AND t.company_id = $2 AND at.agent_id = $3
                    LIMIT 1
                    """,
                    uuid.UUID(str(tool_id)),
                    uuid.UUID(str(company_id)),
                    uuid.UUID(str(agent_id)),
                )
                if not authorized:
                    logger.warning(
                        "unauthorized_agent_tool_attempt",
                        company_id=str(company_id),
                        agent_id=str(agent_id),
                        tool_id=str(tool_id),
                        call_id=call_id,
                    )
                    await conn.execute(
                        """INSERT INTO audit_logs (company_id, action, entity_type, entity_id, new_value)
                           VALUES ($1, 'TOOL_UNAUTHORIZED_ATTEMPT', 'tool', $2, $3::jsonb)""",
                        uuid.UUID(str(company_id)),
                        uuid.UUID(str(tool_id)),
                        json.dumps({"agent_id": str(agent_id), "call_id": call_id}),
                    )
                    return {"status": "forbidden", "message": "Tool is not assigned to this agent."}
        except ValueError:
            return {"status": "error", "message": "Invalid tool or agent UUID"}

        headers = build_internal_headers("orchestrator", str(company_id), user_id="orchestrator-voice", agent_id=str(agent_id))
        try:
            resp = await self._client.post(
                f"{TOOL_ENGINE_URL}/api/tools/{tool_id}/execute",
                headers=headers,
                json={"toolId": str(tool_id), "payload": {**(parameters or {}), "agentId": str(agent_id)}, "call_id": call_id},
            )
            data = resp.json() if resp.headers.get("content-type", "").startswith("application/json") else {"raw": resp.text[:500]}
            if resp.status_code in (200, 202):
                return {"status": "success", "data": data}
            return {"status": "error", "http_status": resp.status_code, "message": data.get("error", "Tool execution failed")}
        except httpx.TimeoutException:
            return {"status": "timeout", "message": "External tool timed out after 6 seconds."}
        except Exception as exc:
            return {"status": "error", "message": str(exc)[:300]}
