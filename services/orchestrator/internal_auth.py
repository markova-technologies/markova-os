"""
Markova OS — Fail-Closed Internal Service HMAC Authentication (Python)
Matches kernel/identity/service-auth.js & api-gateway gateway context signing (P0-SEC-009 / P0-RAG-018).
"""

import hashlib
import hmac
import os
import time
from typing import Dict, Optional

BANNED_SECRETS = frozenset({
    "markova-service-auth-secret-change-in-prod",
    "changeme",
    "dev-secret",
    "secret",
    "mk_stream_sec",
    "mk_whsec_default",
})


def get_service_auth_secret() -> str:
    secret = (os.getenv("SERVICE_AUTH_SECRET") or "").strip()
    if not secret or len(secret) < 32 or secret in BANNED_SECRETS:
        raise RuntimeError(
            "FATAL [P0-SEC-009]: SERVICE_AUTH_SECRET must be set (>= 32 chars, non-default)."
        )
    return secret


def get_telephony_webhook_secret() -> str:
    secret = (
        os.getenv("TELEPHONY_WEBHOOK_SECRET")
        or os.getenv("TWILIO_AUTH_TOKEN")
        or os.getenv("GATEWAY_SECRET")
        or ""
    ).strip()
    if not secret or len(secret) < 32 or secret in BANNED_SECRETS:
        raise RuntimeError(
            "FATAL [P0-SEC-009]: TELEPHONY_WEBHOOK_SECRET must be set (>= 32 chars, non-default)."
        )
    return secret


def build_internal_headers(
    service_name: str,
    company_id: str,
    user_id: str = "",
    agent_id: Optional[str] = None,
) -> Dict[str, str]:
    """
    Generate signed internal service-to-service + gateway context headers.
    Accepted by Node services (`x-service-auth`) and knowledge-service (`x-gateway-sig` / `x-service-auth`).
    """
    secret = get_service_auth_secret()
    ts_ms = str(int(time.time() * 1000))

    svc_payload = f"{service_name}:{ts_ms}"
    svc_sig = hmac.new(secret.encode("utf-8"), svc_payload.encode("utf-8"), hashlib.sha256).hexdigest()

    gw_payload = f"{company_id}:{user_id}:{ts_ms}"
    gw_sig = hmac.new(secret.encode("utf-8"), gw_payload.encode("utf-8"), hashlib.sha256).hexdigest()

    headers = {
        "x-company-id": str(company_id),
        "x-tenant-id": str(company_id),
        "x-user-id": str(user_id),
        "x-service-auth": f"Service {service_name}:{ts_ms}:{svc_sig}",
        "x-gateway-timestamp": ts_ms,
        "x-gateway-sig": gw_sig,
    }
    if agent_id:
        headers["x-agent-id"] = str(agent_id)
    return headers
