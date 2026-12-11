"""
Markova OS — Fail-Closed Internal Service HMAC Authentication (Python)
Matches kernel/identity/service-auth.js & api-gateway gateway context signing (P0-SEC-009 / P0-RAG-018).
"""

import hashlib
import hmac
import os
import time
from typing import Dict, List, Optional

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


def get_service_auth_secrets() -> List[str]:
    """Return active + optional previous SERVICE_AUTH_SECRET for zero-downtime key rotation."""
    secrets = [get_service_auth_secret()]
    prev = (os.getenv("SERVICE_AUTH_SECRET_PREVIOUS") or "").strip()
    if prev and len(prev) >= 32 and prev not in BANNED_SECRETS and prev not in secrets:
        secrets.append(prev)
    return secrets


def verify_internal_request(request, expected_company_id: Optional[str] = None, max_skew_ms: int = 60_000) -> bool:
    """
    Fail-closed verification of internal API Gateway (`x-gateway-sig` + `x-gateway-timestamp`)
    or inter-service (`x-service-auth: Service <svc>:<ts>:<hmac>`) HMAC signatures (RT-02 / RT-07).
    """
    from fastapi import HTTPException

    secrets = get_service_auth_secrets()
    now_ms = int(time.time() * 1000)

    # 1. Signed API Gateway context headers
    gw_sig = (request.headers.get("x-gateway-sig") or "").strip()
    gw_ts = (request.headers.get("x-gateway-timestamp") or "").strip()
    if gw_sig or gw_ts:
        if not gw_sig or not gw_ts:
            raise HTTPException(status_code=401, detail="Incomplete internal gateway signature headers")
        try:
            ts_ms = int(gw_ts)
        except ValueError as exc:
            raise HTTPException(status_code=401, detail="Invalid gateway timestamp format") from exc
        if abs(now_ms - ts_ms) > max_skew_ms:
            raise HTTPException(status_code=401, detail="Gateway signature expired")

        company_id = (
            expected_company_id
            or request.headers.get("x-company-id")
            or request.headers.get("x-tenant-id")
            or ""
        ).strip()
        user_id = (request.headers.get("x-user-id") or "").strip()
        expected_payload = f"{company_id}:{user_id}:{gw_ts}"

        matched = any(
            hmac.compare_digest(
                hmac.new(sec.encode("utf-8"), expected_payload.encode("utf-8"), hashlib.sha256).hexdigest(),
                gw_sig,
            )
            for sec in secrets
        )
        if not matched:
            raise HTTPException(status_code=403, detail="Invalid internal gateway signature")
        return True

    # 2. Signed inter-service auth header (`x-service-auth: Service <name>:<ts>:<sig>`)
    svc_header = (request.headers.get("x-service-auth") or "").strip()
    if svc_header.startswith("Service "):
        parts = svc_header[8:].strip().split(":")
        if len(parts) != 3:
            raise HTTPException(status_code=401, detail="Malformed service auth header")
        svc_name, svc_ts, svc_sig = parts
        try:
            ts_ms = int(svc_ts)
        except ValueError as exc:
            raise HTTPException(status_code=401, detail="Invalid service auth timestamp") from exc
        if abs(now_ms - ts_ms) > max_skew_ms:
            raise HTTPException(status_code=401, detail="Service auth signature expired")

        expected_payload = f"{svc_name}:{svc_ts}"
        matched = any(
            hmac.compare_digest(
                hmac.new(sec.encode("utf-8"), expected_payload.encode("utf-8"), hashlib.sha256).hexdigest(),
                svc_sig,
            )
            for sec in secrets
        )
        if not matched:
            raise HTTPException(status_code=403, detail="Invalid inter-service signature")
        return True

    raise HTTPException(status_code=401, detail="Authentication required (signed gateway or service auth)")


def require_verified_tenant(request, expected_company_id: Optional[str] = None) -> str:
    """
    Shared fail-closed tenant verification helper (A2 / INSA-GAP-02).
    Requires signed gateway/service HMAC headers and binds transaction-local RLS context.
    """
    import uuid
    from fastapi import HTTPException
    from tenant_db import set_current_tenant

    company_id = (
        expected_company_id
        or request.headers.get("x-company-id")
        or request.headers.get("x-tenant-id")
        or ""
    ).strip()
    auth_header = (request.headers.get("Authorization") or "").strip()

    if auth_header == "Bearer demo-token":
        is_local_dev = (
            os.getenv("NODE_ENV", "").lower() == "development"
            and os.getenv("ENABLE_DEMO_AUTH", "false").lower() == "true"
        )
        if not is_local_dev:
            raise HTTPException(status_code=401, detail="Demo authentication is disabled")
        demo_cid = "00000000-0000-0000-0000-000000000000"
        set_current_tenant(demo_cid)
        return demo_cid

    if not company_id:
        raise HTTPException(status_code=401, detail="x-company-id header required")
    try:
        normalized_cid = str(uuid.UUID(company_id))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid company_id UUID") from exc

    verify_internal_request(request, expected_company_id=normalized_cid)
    set_current_tenant(normalized_cid)
    return normalized_cid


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
