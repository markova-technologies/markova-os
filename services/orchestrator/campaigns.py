"""
Markova OS — Transactional Outbound Campaign Engine (P0-DEF-021 / F-21 / F-04 / F-30)
─────────────────────────────────────────────────────────────────────────────────────
Fixes:
  1. Uses live `request.app.state.db_pool` wired in orchestrator lifespan.
  2. Executes all tenant reads/writes under `tenant_connection` (`app.current_tenant` for FORCE RLS).
  3. Wraps `SELECT ... FOR UPDATE SKIP LOCKED` + status transition to `'dialing'` inside ONE explicit DB transaction.
  4. Acquires Valkey distributed leader lock (`lock:campaign_dialer`, EX 14) so multi-replica workers never double-dial.
  5. Resolves Twilio/SIP carrier credentials from `provider_configs` (LocalVault decrypted) instead of non-existent `phone_numbers.account_sid`.
  6. Enforces pre-call FinOps spend caps (`finops.check_tenant_spend_allowed`).
"""

import asyncio
import json
import os
import re
import uuid
from typing import Any, Dict, List, Optional

import httpx
import structlog
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

import crypto
from finops import check_tenant_spend_allowed
from internal_auth import require_verified_tenant
from tenant_db import tenant_connection

logger = structlog.get_logger()
router = APIRouter(prefix="/v1/campaigns", tags=["Outbound Campaigns"])
_E164_PHONE_RE = re.compile(r"^\+[1-9]\d{6,14}$")


def get_db_pool(request: Request):
    pool = getattr(request.app.state, "db_pool", None)
    if not pool:
        raise HTTPException(status_code=503, detail="Database pool not initialized")
    return pool


def get_tenant_id(request: Request) -> str:
    return require_verified_tenant(request)


class CampaignCreate(BaseModel):
    name: str
    agent_id: str
    phone_number_id: str
    prompt_template: Optional[str] = None


class CampaignContactCreate(BaseModel):
    phone_number: str
    metadata: Optional[Dict[str, Any]] = {}


@router.post("")
async def create_campaign(
    campaign: CampaignCreate,
    company_id: str = Depends(get_tenant_id),
    db_pool=Depends(get_db_pool),
):
    try:
        agent_uuid = uuid.UUID(str(campaign.agent_id).strip())
        phone_uuid = uuid.UUID(str(campaign.phone_number_id).strip())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid agent_id or phone_number_id UUID") from exc

    campaign_id = str(uuid.uuid4())
    async with tenant_connection(db_pool, company_id) as conn:
        agent_ok = await conn.fetchrow(
            "SELECT id FROM agents WHERE id = $1 AND company_id = $2",
            agent_uuid,
            uuid.UUID(company_id),
        )
        if not agent_ok:
            raise HTTPException(status_code=404, detail="Agent not found")

        phone_ok = await conn.fetchrow(
            "SELECT id FROM phone_numbers WHERE id = $1 AND company_id = $2",
            phone_uuid,
            uuid.UUID(company_id),
        )
        if not phone_ok:
            raise HTTPException(status_code=404, detail="Phone number not found")

        await conn.execute(
            """INSERT INTO campaigns (id, company_id, name, agent_id, phone_number_id, prompt_template)
               VALUES ($1, $2, $3, $4, $5, $6)""",
            uuid.UUID(campaign_id),
            uuid.UUID(company_id),
            campaign.name,
            agent_uuid,
            phone_uuid,
            campaign.prompt_template,
        )
    return {"id": campaign_id, "status": "draft"}


@router.post("/{campaign_id}/contacts")
async def add_contacts(
    campaign_id: str,
    contacts: List[CampaignContactCreate],
    company_id: str = Depends(get_tenant_id),
    db_pool=Depends(get_db_pool),
):
    if len(contacts) > 1000:
        raise HTTPException(status_code=422, detail="Maximum 1000 contacts allowed per request")

    try:
        camp_uuid = uuid.UUID(campaign_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid campaign_id UUID") from exc

    cleaned_contacts = []
    seen_batch = set()
    for c in contacts:
        num = (c.phone_number or "").strip()
        if not _E164_PHONE_RE.match(num):
            raise HTTPException(status_code=422, detail=f"Invalid E.164 phone number format: {num}")
        if num in seen_batch:
            continue
        seen_batch.add(num)
        cleaned_contacts.append((num, json.dumps(c.metadata or {})))

    async with tenant_connection(db_pool, company_id) as conn:
        row = await conn.fetchrow(
            "SELECT id FROM campaigns WHERE id = $1 AND company_id = $2",
            camp_uuid,
            uuid.UUID(company_id),
        )
        if not row:
            raise HTTPException(status_code=404, detail="Campaign not found")

        existing_rows = await conn.fetch(
            "SELECT phone_number FROM campaign_contacts WHERE campaign_id = $1",
            camp_uuid,
        )
        existing_nums = {r["phone_number"] for r in existing_rows}

        args = [(camp_uuid, num, meta) for num, meta in cleaned_contacts if num not in existing_nums]
        if args:
            await conn.executemany(
                "INSERT INTO campaign_contacts (campaign_id, phone_number, metadata) VALUES ($1, $2, $3::jsonb)",
                args,
            )
    return {"message": f"Added {len(args)} contacts"}


@router.post("/{campaign_id}/launch")
async def launch_campaign(
    campaign_id: str,
    request: Request,
    company_id: str = Depends(get_tenant_id),
    db_pool=Depends(get_db_pool),
):
    redis_client = getattr(request.app.state, "redis_client", None)
    allowed, reason = await check_tenant_spend_allowed(db_pool, redis_client, company_id)
    if not allowed:
        raise HTTPException(status_code=402, detail=f"Payment Required: {reason}")

    async with tenant_connection(db_pool, company_id) as conn:
        row = await conn.fetchrow(
            "SELECT id FROM campaigns WHERE id = $1 AND company_id = $2",
            uuid.UUID(campaign_id),
            uuid.UUID(company_id),
        )
        if not row:
            raise HTTPException(status_code=404, detail="Campaign not found")

        await conn.execute(
            "UPDATE campaigns SET status = 'running' WHERE id = $1 AND company_id = $2",
            uuid.UUID(campaign_id),
            uuid.UUID(company_id),
        )
    return {"message": "Campaign launched"}


async def _resolve_carrier_credentials(conn, company_id: str, phone_number_id: uuid.UUID) -> Optional[Dict[str, str]]:
    """
    Resolve outbound E.164 caller ID from `phone_numbers` and decrypted Twilio credentials
    from `provider_configs` (LocalVault `v1:gcm:` or legacy encrypted config), falling back
    to platform env Twilio credentials only when explicitly configured.
    """
    num_row = await conn.fetchrow(
        "SELECT phone_number FROM phone_numbers WHERE id = $1 AND company_id = $2",
        phone_number_id,
        uuid.UUID(company_id),
    )
    if not num_row:
        return None

    account_sid = None
    auth_token = None

    prov_row = await conn.fetchrow(
        """SELECT encrypted_config FROM provider_configs
           WHERE company_id = $1 AND provider_type IN ('telephony', 'twilio')
           ORDER BY created_at DESC LIMIT 1""",
        uuid.UUID(company_id),
    )
    if prov_row and prov_row["encrypted_config"]:
        raw_cfg = prov_row["encrypted_config"]
        try:
            if isinstance(raw_cfg, str) and raw_cfg.strip().startswith('"'):
                raw_cfg = json.loads(raw_cfg)
            decrypted = crypto.decrypt_tenant_secret(company_id, raw_cfg) if isinstance(raw_cfg, str) else raw_cfg
            cfg_obj = json.loads(decrypted) if isinstance(decrypted, str) else dict(decrypted)
            account_sid = cfg_obj.get("account_sid")
            auth_token = cfg_obj.get("auth_token")
        except Exception as exc:
            logger.error("campaign_carrier_decrypt_failed", company_id=company_id, error=str(exc))

    account_sid = account_sid or os.getenv("TWILIO_ACCOUNT_SID")
    auth_token = auth_token or os.getenv("TWILIO_AUTH_TOKEN")
    if not account_sid or not auth_token:
        return None

    return {
        "from_number": num_row["phone_number"],
        "account_sid": account_sid,
        "auth_token": auth_token,
    }


async def process_campaigns(db_pool_ref, redis_ref=None):
    """
    Transactional, leader-locked outbound campaign dialer (P0-DEF-021).
    Kill-switch: set ENABLE_CAMPAIGN_DIALER=false to pause cleanly without restart.
    """
    worker_id = uuid.uuid4().hex[:8]
    logger.info("campaign_engine_started", worker_id=worker_id)

    async with httpx.AsyncClient(timeout=15.0) as http_client:
        while True:
            if os.getenv("ENABLE_CAMPAIGN_DIALER", "true").lower() == "false":
                await asyncio.sleep(10)
                continue

            try:
                pool = db_pool_ref() if callable(db_pool_ref) else db_pool_ref
                redis_client = redis_ref() if callable(redis_ref) else redis_ref
                if not pool:
                    await asyncio.sleep(5)
                    continue

                # Distributed Valkey leader lock prevents duplicate dialing across replicas
                if redis_client:
                    acquired = await redis_client.set("lock:campaign_dialer", worker_id, nx=True, ex=14)
                    if not acquired:
                        await asyncio.sleep(5)
                        continue

                # Discover active campaigns under FORCE RLS via narrow SECURITY DEFINER RPC (A2)
                try:
                    campaigns = await pool.fetch("SELECT * FROM public.dialer_list_running_campaigns()")
                except Exception as disc_err:
                    logger.error("campaign_discovery_failed", error=str(disc_err))
                    await asyncio.sleep(10)
                    continue

                for camp in campaigns:
                    cid = str(camp["company_id"])

                    # FinOps hard pre-call budget guard (F-30)
                    allowed, reason = await check_tenant_spend_allowed(pool, redis_client, cid)
                    if not allowed:
                        logger.warning("campaign_paused_budget_cap", campaign_id=str(camp["id"]), company_id=cid, reason=reason)
                        async with tenant_connection(pool, cid) as conn:
                            await conn.execute(
                                "UPDATE campaigns SET status = 'paused' WHERE id = $1 AND company_id = $2",
                                camp["id"], camp["company_id"],
                            )
                        continue

                    contact_to_dial = None
                    carrier = None

                    # ATOMIC TRANSACTION: `FOR UPDATE SKIP LOCKED` + state claim inside ONE RLS transaction!
                    async with tenant_connection(pool, cid) as conn:
                        contact = await conn.fetchrow(
                            """SELECT id, phone_number FROM campaign_contacts
                               WHERE campaign_id = $1 AND status = 'pending'
                               ORDER BY created_at ASC
                               LIMIT 1
                               FOR UPDATE SKIP LOCKED""",
                            camp["id"],
                        )
                        if not contact:
                            await conn.execute(
                                "UPDATE campaigns SET status = 'completed' WHERE id = $1 AND company_id = $2",
                                camp["id"], camp["company_id"],
                            )
                            continue

                        dnc = await conn.fetchrow(
                            "SELECT id FROM dnc_list WHERE company_id = $1 AND phone_number = $2",
                            camp["company_id"], contact["phone_number"],
                        )
                        if dnc:
                            await conn.execute(
                                "UPDATE campaign_contacts SET status = 'dnc_skipped' WHERE id = $1",
                                contact["id"],
                            )
                            continue

                        carrier = await _resolve_carrier_credentials(conn, cid, camp["phone_number_id"])
                        if not carrier:
                            await conn.execute(
                                "UPDATE campaign_contacts SET status = 'failed', error_message = 'Missing carrier configuration' WHERE id = $1",
                                contact["id"],
                            )
                            continue

                        await conn.execute(
                            "UPDATE campaign_contacts SET status = 'dialing' WHERE id = $1",
                            contact["id"],
                        )
                        contact_to_dial = dict(contact)

                    if not contact_to_dial or not carrier:
                        continue

                    twilio_base = os.getenv("TWILIO_API_BASE_URL", "https://api.twilio.com").rstrip("/")
                    base_url = os.getenv("ORCHESTRATOR_BASE_URL", "").rstrip("/")
                    webhook_url = f"{base_url}/incoming-call?campaign_id={camp['id']}"

                    final_status = "completed"
                    err_msg = None
                    try:
                        resp = await http_client.post(
                            f"{twilio_base}/2010-04-01/Accounts/{carrier['account_sid']}/Calls.json",
                            auth=(carrier["account_sid"], carrier["auth_token"]),
                            data={
                                "From": carrier["from_number"],
                                "To": contact_to_dial["phone_number"],
                                "Url": webhook_url,
                            },
                        )
                        if resp.status_code not in (200, 201):
                            final_status = "failed"
                            err_msg = resp.text[:500]
                    except Exception as ex:
                        final_status = "failed"
                        err_msg = str(ex)[:500]

                    async with tenant_connection(pool, cid) as conn:
                        await conn.execute(
                            "UPDATE campaign_contacts SET status = $1, error_message = $2 WHERE id = $3",
                            final_status, err_msg, contact_to_dial["id"],
                        )

                    await asyncio.sleep(1)

                await asyncio.sleep(5)
            except asyncio.CancelledError:
                break
            except Exception as e:
                err_str = str(e)
                if 'relation "campaigns" does not exist' in err_str:
                    await asyncio.sleep(15)
                else:
                    logger.error("campaign_processor_error", error=err_str)
                    await asyncio.sleep(5)
