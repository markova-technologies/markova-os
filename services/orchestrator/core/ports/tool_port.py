"""
Markova OS — Hexagonal ToolPort Interface (ADR-07 / P0-SEC-013 / F-13 / F-16 / F-26)
"""
from abc import ABC, abstractmethod
from typing import Any, Dict, Optional


class ToolPort(ABC):
    @abstractmethod
    async def execute_for_agent(
        self,
        company_id: str,
        agent_id: str,
        tool_id: str,
        parameters: Dict[str, Any],
        call_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Verify agent_tools RBAC authorization and execute webhook tool via tool-engine."""
        raise NotImplementedError
