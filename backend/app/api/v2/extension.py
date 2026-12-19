"""Plan basket readings for installed browser connectors. No retailer I/O or client code here."""
from __future__ import annotations

import asyncio
import re
from decimal import Decimal
from functools import lru_cache
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from app.api.v2.auth import _bump_limit, _connect, _secure_write, _session_user
from app.api.v2.stores import name_key
from app.db.v2_sql import LIVE_PRODUCT, MAX_BIGINT
from app.services.v2_connector_stores import pinned_extension
from app.services.v2_extension_packages import Adapter, BrowserPackage

router = APIRouter(prefix="/api/v2/extension", tags=["v2-extension"])
Identifier = Annotated[int, Field(strict=True, gt=0, le=MAX_BIGINT)]
BATCH_SIZE = 10
DAILY_READINGS = 200
# A public observation takes precedence. Never publish a browser reading in the verified history.
_FRESH = """EXISTS (SELECT 1 FROM v2_price_observations o WHERE o.product_id=p.id
            AND o.store_id=$2 AND o.sales_channel=$3 AND o.observed_at>=now()-interval '7 days'
            AND NOT o.superseded AND o.merge_duplicate_of_id IS NULL)"""


class Browser(BaseModel):
    model_config = ConfigDict(extra="forbid")
    connector_id: str = Field(pattern=r"^[a-z][a-z0-9_-]{1,63}$")
    revision: str = Field(pattern=r"^[a-f0-9]{40}$")
    version: str = Field(pattern=r"^[0-9]+\.[0-9]+\.[0-9]+$", max_length=32)


class PlanRequest(Browser):
    product_ids: list[Identifier] = Field(min_length=1, max_length=BATCH_SIZE)
    store_ids: list[Identifier] = Field(default_factory=list, max_length=50)


class ReadingCreate(Browser):
    lease: UUID
    product_id: Identifier
    store_id: Identifier
    store_key: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,100}$")
    ean: str = Field(pattern=r"^([0-9]{8}|[0-9]{12,14})$")
    currency: Literal["EUR"]
    price: Decimal = Field(gt=0, lt=10000, max_digits=7, decimal_places=2)
    available: bool = Field(strict=True)


@lru_cache(maxsize=64)
def _adapters(store_id: int, connector: str, revision: str, version: str) -> list[Adapter]:
    _, item = pinned_extension(store_id, connector, revision, version)
    return BrowserPackage.model_validate(item["extension"]).adapters


async def _active(connection, payload: Browser) -> list[Adapter]:
    # The installation is checked even when the immutable revision metadata is cached.
    store_id = await connection.fetchval(
        """SELECT store_id FROM v2_connector_installations WHERE connector_id=$1
           AND kind='extension' AND enabled AND commit_sha=$2 AND version=$3 FOR SHARE""",
        payload.connector_id, payload.revision, payload.version)
    if store_id is None:
        raise HTTPException(409, "Version de l’extension inactive. Vérifiez les paramètres.")
    try:
        return await asyncio.to_thread(_adapters, store_id, payload.connector_id, payload.revision, payload.version)
    except (OSError, ValueError) as exc:
        raise HTTPException(503, "Extension indisponible.") from exc


async def _targets(connection, adapters: list[Adapter], store_ids: list[int]):
    """Require a known outlet ID or an exact, unambiguous directory match, never a town alone."""
    rows = await connection.fetch(
        """SELECT s.id,s.name,s.city,s.postal_code,s.external_store_id,r.name AS retailer,g.name AS group_name
           FROM v2_stores s JOIN v2_retailers r ON r.id=s.retailer_id
           JOIN v2_retailer_groups g ON g.id=r.group_id
           WHERE s.id=ANY($1) AND s.active AND NOT EXISTS (
               SELECT 1 FROM v2_content_merges m WHERE m.kind='store' AND m.from_id=s.id)
           AND (s.osm_id IS NOT NULL OR EXISTS (SELECT 1 FROM v2_price_observations o WHERE o.store_id=s.id))
           ORDER BY s.id""", store_ids)
    for row in rows:
        matches = []
        for adapter in adapters:
            if adapter.retailer.casefold() not in (row["retailer"].casefold(), row["group_name"].casefold()):
                continue
            external = row["external_store_id"]
            if external and not adapter.stores:
                # The same bounded key format is required in jobs and readings.
                if re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", external):
                    matches.append((adapter, external))
            for outlet in adapter.stores:
                if external:
                    exact = external == outlet.key
                else:
                    exact = all(name_key(row[field] or "") == name_key(getattr(outlet, field)) != ""
                                for field in ("name", "city", "postal_code"))
                if exact:
                    matches.append((adapter, outlet.key))
        if len(matches) == 1:
            yield row, *matches[0]


async def _reserve(connection, payload, user_id, store_id, adapter, key):
    # Both successes and in-flight requests occupy the same unique product/store/channel row.
    # A slow tab, concurrent basket, or retry cannot overwrite a still-valid price.
    return await connection.fetch(
        f"""INSERT INTO v2_extension_prices AS existing
            (product_id,store_id,sales_channel,connector_id,revision,adapter,store_key,ean,
             lease,requested_by,expires_at)
            SELECT p.id,$2,$3,$4,$5,$6,$7,p.data->>'ean',gen_random_uuid(),$8,now()+interval '5 minutes'
            FROM v2_products p WHERE p.id=ANY($1::bigint[]) AND {LIVE_PRODUCT}
              AND p.data->>'ean' ~ '^([0-9]{{8}}|[0-9]{{12,14}})$'
              AND NOT {_FRESH} AND NOT v2_store_product_held(p.id,$2,$3)
            ORDER BY p.id
            ON CONFLICT(product_id,store_id,sales_channel) DO UPDATE SET
                lease=excluded.lease,requested_by=excluded.requested_by,expires_at=excluded.expires_at,
                connector_id=excluded.connector_id,revision=excluded.revision,adapter=excluded.adapter,
                store_key=excluded.store_key,ean=excluded.ean,price=NULL,available=NULL,observed_at=NULL
            WHERE existing.expires_at<=now() OR existing.ean<>excluded.ean
              OR (existing.connector_id=excluded.connector_id AND
                  (existing.revision<>excluded.revision OR existing.store_key<>excluded.store_key))
              OR NOT EXISTS (SELECT 1 FROM v2_connector_installations ci WHERE ci.enabled
                             AND ci.connector_id=existing.connector_id AND ci.commit_sha=existing.revision)
            RETURNING product_id,ean,lease""",
        payload.product_ids, store_id, adapter.channel, payload.connector_id, payload.revision,
        adapter.id, key, user_id)


@router.post("/plan")
async def plan(payload: PlanRequest, request: Request, response: Response):
    """Plan a small batch at a single selected store. The browser asks again for the remaining stores."""
    _secure_write(request)
    response.headers["Cache-Control"] = "no-store"
    connection = await _connect()
    try:
        user = await _session_user(connection, request)
        if not payload.store_ids:
            return {"job": None}
        if await _bump_limit(connection, f"extension-plans:{user['id']}", 3600) > 180:
            raise HTTPException(429, "Trop de demandes de relevés.")
        async with connection.transaction():
            adapters = await _active(connection, payload)
            await connection.execute("""DELETE FROM v2_extension_prices WHERE id IN
                (SELECT id FROM v2_extension_prices WHERE expires_at<now() LIMIT 100 FOR UPDATE SKIP LOCKED)""")
            async for store, adapter, key in _targets(connection, adapters, payload.store_ids):
                rows = await _reserve(connection, payload, user["id"], store["id"], adapter, key)
                if rows:
                    # Count actual reservations, including failures and cancellations. A cache hit is free.
                    charged = await connection.fetchval(
                        """INSERT INTO v2_extension_budget AS b(user_id,budget_day,requested)
                           VALUES($1,(now() AT TIME ZONE 'Europe/Paris')::date,$2)
                           ON CONFLICT(user_id) DO UPDATE SET budget_day=excluded.budget_day,
                             requested=excluded.requested + CASE WHEN b.budget_day=excluded.budget_day
                                                                THEN b.requested ELSE 0 END
                           RETURNING requested""", user["id"], len(rows))
                    if charged > DAILY_READINGS:
                        raise HTTPException(429, "Plafond quotidien de relevés atteint.")
                    return {"job": {"adapter": adapter.id, "store_id": store["id"], "store_key": key,
                                    "name": store["name"], "items": sorted(
                                        map(dict, rows), key=lambda r: payload.product_ids.index(r["product_id"]))}}
        return {"job": None}
    finally:
        await connection.close()


@router.post("/readings", status_code=201)
async def record_reading(payload: ReadingCreate, request: Request, response: Response):
    _secure_write(request)
    response.headers["Cache-Control"] = "no-store"
    connection = await _connect()
    try:
        user = await _session_user(connection, request)
        if await _bump_limit(connection, f"extension-readings:{user['id']}", 3600) > 600:
            raise HTTPException(429, "Trop de relevés.")
        async with connection.transaction():
            adapters = await _active(connection, payload)
            async for store, adapter, key in _targets(connection, adapters, [payload.store_id]):
                if key != payload.store_key:
                    break
                saved = await connection.fetchval(
                    f"""UPDATE v2_extension_prices e SET price=$4,available=$5,observed_at=now(),
                            requested_by=NULL,lease=NULL,expires_at=now()+interval '48 hours'
                        FROM v2_products p WHERE e.lease=$1 AND e.expires_at>now() AND e.store_id=$2
                          AND e.sales_channel=$3 AND e.requested_by=$6 AND e.connector_id=$7
                          AND e.revision=$8 AND e.adapter=$9 AND e.store_key=$10
                          AND e.product_id=$11 AND e.ean=$12 AND p.id=e.product_id AND p.data->>'ean'=e.ean
                          AND {LIVE_PRODUCT} AND NOT {_FRESH} AND NOT v2_store_product_held(p.id,$2,$3)
                        RETURNING true""",
                    payload.lease, store["id"], adapter.channel, payload.price, payload.available, user["id"],
                    payload.connector_id, payload.revision, adapter.id, key, payload.product_id, payload.ean)
                if saved:
                    return {"saved": True}
            raise HTTPException(409, "Relevé expiré ou différent de la demande.")
    finally:
        await connection.close()


class Release(BaseModel):
    leases: list[UUID] = Field(min_length=1, max_length=BATCH_SIZE)


@router.post("/release")
async def release(payload: Release, request: Request):
    """Free only this user's unfinished reservations when their selection changes."""
    _secure_write(request)
    connection = await _connect()
    try:
        user = await _session_user(connection, request)
        await connection.execute(
            "DELETE FROM v2_extension_prices WHERE lease=ANY($1::uuid[]) AND requested_by=$2 AND price IS NULL",
            payload.leases, user["id"])
        return {"released": True}
    finally:
        await connection.close()
