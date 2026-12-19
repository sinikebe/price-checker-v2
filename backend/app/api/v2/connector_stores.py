"""Administrator-managed GitHub stores and connector installations."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import shutil
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field, SecretStr, field_validator

from app.api.v2.auth import _bump_limit, _connect, _limit_key, _secure_write, _session_user
from app.services.v2_extension_packages import read_package, read_bookmarklet
from app.api.v2.setup import _dev, _require_admin
from app.services import v2_logbook as logbook
from app.services.v2_connector_stores import (
    fetch_store, generate_key, key_path, load_installed, public_key,
    pinned_extension, repository_url, save_key, store_dir, validate_catalog,
)

router = APIRouter(prefix="/api/v2/connector-stores", tags=["v2-connector-stores"])
logger = logging.getLogger(__name__)

# A basket can request refreshes anonymously. Bound demand before invoking
# private collectors: one shared, durable budget per connector and a smaller
# budget per client. Both count products, one unit each, however many a request
# batches. The worker's own cadence remains the final traffic bound.
REFRESH_REQUESTS_PER_HOUR = 12
CLIENT_REFRESH_REQUESTS_PER_HOUR = 6
# Price pages request readings on view, also anonymously. They draw on their own,
# smaller budgets so that browsing can never use up what a basket is entitled to.
PAGE_REFRESH_REQUESTS_PER_HOUR = 6
CLIENT_PAGE_REFRESH_REQUESTS_PER_HOUR = 3
PAGE_VIEWS_PER_MINUTE = 30  # price pages asking for a refresh, per client, before any connector code runs
STATUS_HOOK_SECONDS = 5  # a connector's status hook answers within this, or the page shows it unavailable
# What loading an installed connector's code can raise (FileNotFoundError is an OSError).
_LOAD_ERRORS = (ImportError, ValueError, OSError)


class StoreCreate(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    repository: str = Field(min_length=1, max_length=200)
    private: bool = False
    private_key: SecretStr | None = None


class KeyChange(BaseModel):
    private_key: SecretStr


class InstallationChange(BaseModel):
    action: Literal["install", "update", "rollback", "enable", "disable"]
    expected_commit: str | None = None
    expected_installed_commit: str | None = None


MAX_SECRET_LENGTH = 256


class ConnectorSettingsChange(BaseModel):
    """Booleans and integers, and short strings for write-only secret fields such as an API key."""

    expected_revision: int = Field(ge=0)
    values: dict[str, bool | int | str]

    @field_validator("values")
    @classmethod
    def bounded(cls, values: dict[str, bool | int | str]) -> dict[str, bool | int | str]:
        if len(values) > 32 or any(len(key) > 64 for key in values):
            raise ValueError("Trop de réglages.")
        if any(isinstance(value, str) and len(value) > MAX_SECRET_LENGTH for value in values.values()):
            raise ValueError("Valeur trop longue.")
        return values


class BasketRefreshBatch(BaseModel):
    product_ids: list[int] = Field(min_length=1, max_length=50)


def _product_ids(payload: BasketRefreshBatch) -> list[int]:
    """The requested products once each, in order; any id below 1 is refused."""
    ids = list(dict.fromkeys(payload.product_ids))
    if any(product_id <= 0 for product_id in ids):
        raise HTTPException(status_code=422, detail="Produit invalide.")
    return ids


def _unranked(status: str) -> dict:
    """A price-page status with no queue position."""
    return {"status": status, "rank": None}


async def _installed_module(store_id: int, connector_id: str, commit: str):
    """Load an installed connector's pinned code off the event loop (the first load runs its import)."""
    return await asyncio.to_thread(load_installed, store_id, connector_id, commit)


async def _check_revision(connection, store_id: int, connector_id: str, commit: str, kind: str, version: str):
    # Serialize competing activations. An explicit conflict works in both directions,
    # including a legacy collector that polls even with an empty queue.
    await connection.execute("SELECT pg_advisory_xact_lock(218914074)")
    active = await connection.fetch(
        """SELECT store_id,connector_id,commit_sha,kind,version FROM v2_connector_installations
           WHERE enabled AND connector_id<>$1""", connector_id)
    conflicts = []
    if kind == "extension":
        _, item = await asyncio.to_thread(pinned_extension, store_id, connector_id, commit, version)
        conflicts = item["extension"].get("conflicts", [])
    for other in active:
        incompatible = other["connector_id"] in conflicts
        if other["kind"] == "extension":
            _, item = await asyncio.to_thread(pinned_extension, other["store_id"], other["connector_id"],
                                              other["commit_sha"], other["version"])
            incompatible |= connector_id in item["extension"].get("conflicts", [])
        if incompatible:
            raise HTTPException(409, f"Désactivez d’abord le connecteur {other['connector_id']} pour éviter les doublons.")
    if kind == "server":
        return await _installed_module(store_id, connector_id, commit)


def _catalog(raw):
    return raw if isinstance(raw, list) else json.loads(raw)


async def _store(connection, store_id: int):
    row = await connection.fetchrow("SELECT * FROM v2_connector_stores WHERE id=$1", store_id)
    if not row:
        raise HTTPException(status_code=404, detail="Store introuvable.")
    return row


async def _list(connection):
    stores = await connection.fetch("SELECT * FROM v2_connector_stores ORDER BY id")
    installed = await connection.fetch("SELECT * FROM v2_connector_installations ORDER BY connector_id")
    by_store: dict[int, list[dict]] = {}
    for item in installed:
        by_store.setdefault(item["store_id"], []).append(dict(item))
    result = []
    for row in stores:
        has_key = key_path(row["id"]).is_file()
        # Deriving the public key runs ssh-keygen: keep it off the event loop.
        public = await asyncio.to_thread(public_key, row["id"]) if row["private"] and has_key else None
        result.append({"id": row["id"], "name": row["name"], "repository": row["repository"],
                       "private": row["private"], "has_key": has_key,
                       "public_key": public, "can_fetch_dev": _dev(),
                       "catalog": _catalog(row["catalog"]), "fetched_commit": row["fetched_commit"],
                       "fetched_at": row["fetched_at"], "installations": by_store.get(row["id"], [])})
    return {"stores": result}


@router.get("")
async def list_stores(request: Request):
    await _require_admin(request)
    connection = await _connect()
    try:
        return await _list(connection)
    finally:
        await connection.close()


@router.get("/versions")
async def installed_versions():
    connection = await _connect()
    try:
        rows = await connection.fetch(
            "SELECT store_id,connector_id,version,commit_sha,enabled,kind "
            "FROM v2_connector_installations ORDER BY connector_id")
        items = []
        for row in rows:
            root = store_dir(row["store_id"]) / "revisions" / row["commit_sha"]
            try:
                catalog = await asyncio.to_thread(validate_catalog, root)
                item = next(part for part in catalog
                            if part["id"] == row["connector_id"])
            except (OSError, ValueError, StopIteration):
                continue
            items.append({"id": item["id"], "name": item["name"],
                          "version": row["version"], "enabled": row["enabled"],
                          "minimum_version": item.get("extension", {}).get("minimum_version", row["version"]),
                          "revision": row["commit_sha"] if row["kind"] == "extension" else None,
                          "type": row["kind"], "bookmarklet": item.get("extension", {}).get("bookmarklet", False),
                          "changelog": item["changelog"]})
        return {"connectors": items}
    finally:
        await connection.close()


@router.get("/{connector_id}/extension")
async def extension_assets(connector_id: str, request: Request, response: Response, bookmarklet: bool = False):
    """No client-supplied path, revision, or arbitrary repository file is ever served."""
    response.headers["Cache-Control"] = "private, no-store"
    connection = await _connect()
    try:
        await _session_user(connection, request)
        row = await connection.fetchrow(
            "SELECT store_id,commit_sha,version FROM v2_connector_installations "
            "WHERE connector_id=$1 AND kind='extension' AND enabled", connector_id)
        if not row:
            raise HTTPException(404, "Extension inactive ou absente.")
        try:
            root, item = await asyncio.to_thread(
                pinned_extension, row["store_id"], connector_id, row["commit_sha"], row["version"])
            if bookmarklet and not item["extension"].get("bookmarklet"):
                raise HTTPException(404, "Favori absent.")
            package = await asyncio.to_thread(read_bookmarklet if bookmarklet else read_package, root, item)
            return {**package, "revision": row["commit_sha"]}
        except (OSError, ValueError) as exc:
            raise HTTPException(503, "Extension indisponible.") from exc
    finally:
        await connection.close()


@router.post("", status_code=201)
async def add_store(payload: StoreCreate, request: Request):
    _secure_write(request)
    await _require_admin(request)
    try:
        repository, _ = repository_url(payload.repository)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if payload.private_key and not payload.private:
        raise HTTPException(status_code=422, detail="Une clé SSH exige un store privé.")
    connection = await _connect()
    try:
        existing = await connection.fetchval("SELECT id FROM v2_connector_stores WHERE repository=$1", repository)
        if existing:
            raise HTTPException(status_code=409, detail="Ce dépôt est déjà ajouté.")
        store_id = await connection.fetchval(
            "INSERT INTO v2_connector_stores(name,repository,private) VALUES($1,$2,$3) RETURNING id",
            payload.name.strip(), repository, payload.private)
        if payload.private_key:
            try:
                await asyncio.to_thread(save_key, store_id, payload.private_key.get_secret_value())
            except ValueError as exc:
                await connection.execute("DELETE FROM v2_connector_stores WHERE id=$1", store_id)
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        return await _list(connection)
    finally:
        await connection.close()


@router.put("/{store_id}/key")
async def set_key(store_id: int, payload: KeyChange, request: Request):
    _secure_write(request)
    await _require_admin(request)
    connection = await _connect()
    try:
        store = await _store(connection, store_id)
        if not store["private"]:
            raise HTTPException(status_code=422, detail="Ce store est public.")
        try:
            await asyncio.to_thread(save_key, store_id, payload.private_key.get_secret_value())
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return await _list(connection)
    finally:
        await connection.close()


@router.post("/{store_id}/key/generate")
async def create_key(store_id: int, request: Request):
    _secure_write(request)
    await _require_admin(request)
    connection = await _connect()
    try:
        store = await _store(connection, store_id)
        if not store["private"]:
            raise HTTPException(status_code=422, detail="Ce store est public.")
        if key_path(store_id).exists():
            raise HTTPException(status_code=409, detail="Une clé existe déjà ; utilisez l’import pour la remplacer.")
        await asyncio.to_thread(generate_key, store_id)
        return await _list(connection)
    finally:
        await connection.close()


@router.post("/{store_id}/refresh")
async def refresh_store(store_id: int, request: Request, branch: Literal["dev"] | None = None):
    _secure_write(request)
    await _require_admin(request)
    if branch == "dev" and not _dev():
        raise HTTPException(403, "Le catalogue dev est réservé aux instances de développement.")
    connection = await _connect()
    try:
        store = await _store(connection, store_id)
        try:
            commit, catalog = await fetch_store(store_id, store["repository"], store["private"],
                                                development=branch == "dev")
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        await connection.execute(
            "UPDATE v2_connector_stores SET catalog=$1::jsonb,fetched_commit=$2,fetched_at=now() WHERE id=$3",
            json.dumps(catalog), commit, store_id)
        return await _list(connection)
    finally:
        await connection.close()


async def _run_connector_hook(hook, connection, *, invalid: str, failed: str) -> None:
    """Run a connector's setup or resume hook and report its failure to the administrator.

    A ValueError carries a message the connector wrote for the administrator (for example
    an ambiguous store) and is shown as is. Any other failure is logged and reported
    generically, without leaking its details. The caller's transaction rolls back either way.
    """
    if not callable(hook):
        raise HTTPException(status_code=422, detail=invalid)
    try:
        await hook(connection)
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)[:300] or failed) from exc
    except Exception as exc:
        logger.exception("Connector hook failed")
        raise HTTPException(status_code=503, detail=failed) from exc


async def _resume(connection, module) -> None:
    """Run the connector's optional resume hook, so a connector that paused itself starts again."""
    resume = getattr(module, "resume", None)
    if resume is not None:
        await _run_connector_hook(
            resume, connection, invalid="Reprise du connecteur invalide.",
            failed="La reprise du connecteur a échoué ; consultez les journaux du serveur.")


@router.put("/{store_id}/connectors/{connector_id}")
async def change_installation(store_id: int, connector_id: str, payload: InstallationChange, request: Request):
    _secure_write(request)
    await _require_admin(request)
    connection = await _connect()
    try:
        async with connection.transaction():
            store = await connection.fetchrow("SELECT * FROM v2_connector_stores WHERE id=$1 FOR UPDATE", store_id)
            if not store:
                raise HTTPException(status_code=404, detail="Store introuvable.")
            current = await connection.fetchrow(
                "SELECT * FROM v2_connector_installations WHERE connector_id=$1 FOR UPDATE", connector_id)
            if current and current["store_id"] != store_id:
                raise HTTPException(status_code=409, detail="Connecteur déjà installé depuis un autre store.")
            if payload.expected_installed_commit != (current["commit_sha"] if current else None):
                raise HTTPException(status_code=409, detail="Installation modifiée ; actualisez la page.")
            if payload.action in ("install", "update"):
                if payload.expected_commit != store["fetched_commit"] or not payload.expected_commit:
                    raise HTTPException(status_code=409, detail="Catalogue modifié ; actualisez le store.")
                item = next((part for part in _catalog(store["catalog"]) if part["id"] == connector_id), None)
                if item is None:
                    raise HTTPException(status_code=404, detail="Connecteur absent du catalogue.")
                if payload.action == "install" and current or payload.action == "update" and not current:
                    raise HTTPException(status_code=409, detail="État d’installation inattendu.")
                if current and tuple(map(int, item["version"].split("."))) <= tuple(map(int, current["version"].split("."))):
                    raise HTTPException(status_code=409, detail="Une mise à jour exige une version de connecteur supérieure.")
                kind = item.get("type", "server")
                if current and current["kind"] != kind:
                    raise HTTPException(409, "Un changement de type exige une réinstallation.")
                try:
                    module = await _check_revision(connection, store_id, connector_id, store["fetched_commit"], kind, item["version"])
                except _LOAD_ERRORS as exc:
                    logger.warning("Connector validation failed: %s", type(exc).__name__)
                    raise HTTPException(status_code=422, detail="Code du connecteur incompatible ou introuvable.") from exc
                setup = getattr(module, "setup", None)
                if setup is not None:
                    await _run_connector_hook(
                        setup, connection, invalid="Initialisation du connecteur invalide.",
                        failed="L’initialisation du connecteur a échoué ; consultez les journaux du serveur.")
                if current:
                    await connection.execute(
                        "UPDATE v2_connector_installations SET version=$1,commit_sha=$2,"
                        "previous_version=$3,previous_commit=$4,updated_at=now() "
                        "WHERE connector_id=$5", item["version"], store["fetched_commit"],
                        current["version"] if item["rollback_supported"] else None,
                        current["commit_sha"] if item["rollback_supported"] else None, connector_id)
                else:
                    await connection.execute(
                        "INSERT INTO v2_connector_installations(connector_id,store_id,version,commit_sha,kind) "
                        "VALUES($1,$2,$3,$4,$5)", connector_id, store_id, item["version"], store["fetched_commit"], kind)
                    # A connector that paused itself keeps that state in its own tables across an
                    # uninstall. A fresh installation is enabled, so let it resume like an enable does.
                    await _resume(connection, module)
            elif payload.action == "rollback":
                if not current or not current["previous_commit"]:
                    raise HTTPException(status_code=409, detail="Aucune version précédente disponible.")
                try:
                    await _check_revision(connection, store_id, connector_id, current["previous_commit"], current["kind"], current["previous_version"])
                except _LOAD_ERRORS as exc:
                    raise HTTPException(status_code=422, detail="Version précédente indisponible.") from exc
                await connection.execute(
                    "UPDATE v2_connector_installations SET version=$1,commit_sha=$2,"
                    "previous_version=$3,previous_commit=$4,updated_at=now() WHERE connector_id=$5",
                    current["previous_version"], current["previous_commit"], current["version"],
                    current["commit_sha"], connector_id)
            elif payload.action in ("enable", "disable"):
                if not current:
                    raise HTTPException(status_code=404, detail="Connecteur non installé.")
                if payload.action == "enable" and not current["enabled"]:
                    try:
                        module = await _check_revision(connection, store_id, connector_id, current["commit_sha"], current["kind"], current["version"])
                    except _LOAD_ERRORS as exc:
                        raise HTTPException(status_code=422, detail="Code du connecteur indisponible.") from exc
                    await _resume(connection, module)
                await connection.execute(
                    "UPDATE v2_connector_installations SET enabled=$1,updated_at=now() WHERE connector_id=$2",
                    payload.action == "enable", connector_id)
        return await _list(connection)
    finally:
        await connection.close()


async def _settings_hook(
    connection, store_id: int, connector_id: str, hook_name: str, *, commit: str | None = None
):
    """The installed connector's settings hook; pass `commit` when the caller already read the installation."""
    if commit is None:
        row = await connection.fetchrow(
            "SELECT commit_sha FROM v2_connector_installations WHERE store_id=$1 AND connector_id=$2 AND kind='server'",
            store_id,
            connector_id,
        )
        if not row:
            raise HTTPException(status_code=404, detail="Connecteur non installé.")
        commit = row["commit_sha"]
    try:
        module = await _installed_module(store_id, connector_id, commit)
    except _LOAD_ERRORS as exc:
        raise HTTPException(
            status_code=503, detail="Code du connecteur indisponible."
        ) from exc
    hook = getattr(module, hook_name, None)
    if not callable(hook):
        raise HTTPException(
            status_code=404,
            detail="Cette version du connecteur ne propose pas de réglages.",
        )
    return hook


def _without_secrets(settings):
    """Never pass a secret field's value to the browser, whatever the connector's read hook returned."""
    if not isinstance(settings, dict) or not isinstance(settings.get("fields"), list) or not isinstance(settings.get("values"), dict):
        return settings
    secret = {field.get("key") for field in settings["fields"] if isinstance(field, dict) and field.get("type") == "secret"}
    return {**settings, "values": {key: value for key, value in settings["values"].items() if key not in secret}}


@router.get("/{store_id}/connectors/{connector_id}/settings")
async def connector_settings(store_id: int, connector_id: str, request: Request):
    await _require_admin(request)
    connection = await _connect()
    try:
        hook = await _settings_hook(connection, store_id, connector_id, "settings_read")
        return _without_secrets(await hook(connection))
    finally:
        await connection.close()


@router.put("/{store_id}/connectors/{connector_id}/settings")
async def update_connector_settings(
    store_id: int, connector_id: str, payload: ConnectorSettingsChange, request: Request
):
    _secure_write(request)
    await _require_admin(request)
    connection = await _connect()
    try:
        async with connection.transaction():
            # Serialize with installation changes so a pinned module cannot be
            # switched while its settings hook runs.
            row = await connection.fetchrow(
                "SELECT commit_sha FROM v2_connector_installations "
                "WHERE store_id=$1 AND connector_id=$2 AND kind='server' FOR UPDATE",
                store_id,
                connector_id,
            )
            if not row:
                raise HTTPException(status_code=404, detail="Connecteur non installé.")
            hook = await _settings_hook(
                connection, store_id, connector_id, "settings_write", commit=row["commit_sha"]
            )
            try:
                await hook(connection, payload.expected_revision, payload.values)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            read = await _settings_hook(
                connection, store_id, connector_id, "settings_read", commit=row["commit_sha"]
            )
            return _without_secrets(await read(connection))
    finally:
        await connection.close()


@router.delete("/{store_id}/connectors/{connector_id}")
async def remove_installation(store_id: int, connector_id: str, request: Request):
    _secure_write(request)
    await _require_admin(request)
    connection = await _connect()
    try:
        deleted = await connection.fetchval(
            "DELETE FROM v2_connector_installations WHERE store_id=$1 AND connector_id=$2 RETURNING connector_id",
            store_id, connector_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="Installation introuvable.")
        return await _list(connection)
    finally:
        await connection.close()


@router.delete("/{store_id}")
async def remove_store(store_id: int, request: Request):
    _secure_write(request)
    await _require_admin(request)
    connection = await _connect()
    try:
        await _store(connection, store_id)
        await connection.execute("DELETE FROM v2_connector_stores WHERE id=$1", store_id)
        await asyncio.to_thread(shutil.rmtree, store_dir(store_id), ignore_errors=True)
        return await _list(connection)
    finally:
        await connection.close()


async def _journal_queue(connection, connector_id: str, origin: str, outcomes: dict[str, str]) -> None:
    """Journal what a request did to a connector's queue: one summary, and one line per product queued."""
    counts = logbook.outcome_counts(list(outcomes.values()))
    await logbook.log_event(connection, "connector.queue.requested", connector=connector_id, origin=origin,
                            requested=len(outcomes), **counts)
    for product_id, outcome in outcomes.items():
        if outcome == "queued":
            await logbook.log_event(connection, "connector.queue.added", connector=connector_id,
                                    product_id=int(product_id), origin=origin)


async def enqueue_installed(
    connection, connector_id: str, product_id: int, *, basket: bool = False
) -> str:
    row = await connection.fetchrow(
        "SELECT store_id,commit_sha FROM v2_connector_installations WHERE connector_id=$1 AND enabled AND kind='server'",
        connector_id)
    if not row:
        return "disabled"
    try:
        module = await _installed_module(row["store_id"], connector_id, row["commit_sha"])
        hook = getattr(module, "enqueue_basket", None) if basket else None
        return await (hook if callable(hook) else module.enqueue)(connection, product_id)
    except _LOAD_ERRORS:
        logger.exception("Connector %s unavailable", connector_id)
        return "unavailable"


async def page_product_statuses(connection, connector_id: str, product_ids: list[int]) -> dict[str, dict]:
    """Read an installed connector's optional, database-only price-page status hook."""
    row = await connection.fetchrow(
        "SELECT store_id,commit_sha FROM v2_connector_installations WHERE connector_id=$1 AND enabled AND kind='server'",
        connector_id,
    )
    fallback = {str(product_id): _unranked("disabled") for product_id in product_ids}
    if not row:
        return fallback
    try:
        module = await _installed_module(row["store_id"], connector_id, row["commit_sha"])
    except _LOAD_ERRORS:
        logger.exception("Connector %s unavailable", connector_id)
        return {key: _unranked("unavailable") for key in fallback}
    hook = getattr(module, "product_statuses", None)
    if not callable(hook):
        return {key: _unranked("unsupported") for key in fallback}
    try:
        raw = await asyncio.wait_for(hook(connection, product_ids), STATUS_HOOK_SECONDS)
    except Exception:  # connector code is third-party (or too slow): a price page must still load
        logger.exception("Connector %s status hook failed", connector_id)
        return {key: _unranked("unavailable") for key in fallback}
    if not isinstance(raw, dict):
        raise HTTPException(status_code=503, detail="État du connecteur invalide.")
    result = {}
    for product_id in product_ids:
        item = raw.get(str(product_id))
        if not isinstance(item, dict) or not isinstance(item.get("status"), str):
            raise HTTPException(status_code=503, detail="État du connecteur invalide.")
        rank = item.get("rank")
        if rank is not None and (type(rank) is not int or rank < 1):
            raise HTTPException(status_code=503, detail="État du connecteur invalide.")
        store_name = item.get("store_name")
        if store_name is not None and (not isinstance(store_name, str) or len(store_name) > 200):
            raise HTTPException(status_code=503, detail="État du connecteur invalide.")
        result[str(product_id)] = {"status": item["status"], "rank": rank,
                                   "store_name": store_name}
    return result


class _BudgetSpent(Exception):
    pass


async def _admit_refresh(
    connection, connector_id: str, request: Request, product_ids: list[int], *, page: bool = False
) -> list[int] | None:
    """Charge one unit of the client and shared budgets per product, in order, until one is spent.

    Basket and price-page requests use separate budgets. Returns the admitted
    products (a prefix of `product_ids`), or None when the connector is not
    enabled. A product is charged to both budgets or to neither.
    """
    scope = "connector-page-refresh" if page else "connector-refresh"
    client_limit = CLIENT_PAGE_REFRESH_REQUESTS_PER_HOUR if page else CLIENT_REFRESH_REQUESTS_PER_HOUR
    shared_limit = PAGE_REFRESH_REQUESTS_PER_HOUR if page else REFRESH_REQUESTS_PER_HOUR
    async with connection.transaction():
        installed = await connection.fetchval(
            "SELECT 1 FROM v2_connector_installations WHERE connector_id=$1 AND enabled AND kind='server'",
            connector_id)
        if not installed:
            return None
        client_key = _limit_key(f"{scope}:{connector_id}", request)
        shared_key = hashlib.sha256(f"{scope}:shared:{connector_id}".encode()).hexdigest()
        admitted: list[int] = []
        for product_id in product_ids:
            try:
                async with connection.transaction():  # savepoint: a refused product is not charged
                    if (await _bump_limit(connection, client_key, 3600) > client_limit
                            or await _bump_limit(connection, shared_key, 3600) > shared_limit):
                        raise _BudgetSpent
            except _BudgetSpent:
                break
            admitted.append(product_id)
        if not admitted:
            raise HTTPException(status_code=429, detail="Rafraîchissements trop fréquents.")
    # Commit admission before connector code; failure cannot refund demand.
    return admitted


@router.post("/{connector_id}/products/refresh")
async def request_basket_refresh(
    connector_id: str, payload: BasketRefreshBatch, request: Request
):
    _secure_write(request)
    ids = _product_ids(payload)
    connection = await _connect()
    try:
        admitted = await _admit_refresh(connection, connector_id, request, ids)
        if admitted is None:
            return {"products": {str(product_id): "disabled" for product_id in ids}}
        # Products beyond the budget are reported, not queued; the client may retry later.
        statuses = {str(product_id): "rate_limited" for product_id in ids}
        for product_id in admitted:
            statuses[str(product_id)] = await enqueue_installed(
                connection, connector_id, product_id, basket=True)
        await _journal_queue(connection, connector_id, "basket", statuses)
        return {"products": statuses}
    finally:
        await connection.close()


@router.post("/{connector_id}/products/status")
async def connector_product_statuses(
    connector_id: str, payload: BasketRefreshBatch, request: Request
):
    """The reading status of products (queued, being read): administrators only."""
    _secure_write(request)
    await _require_admin(request)
    ids = _product_ids(payload)
    connection = await _connect()
    try:
        return {"products": await page_product_statuses(connection, connector_id, ids)}
    finally:
        await connection.close()


@router.post("/{connector_id}/products/page-refresh")
async def request_page_refresh(
    connector_id: str, payload: BasketRefreshBatch, request: Request
):
    """Admit only eligible products; a page view never promotes basket priority."""
    _secure_write(request)
    ids = _product_ids(payload)
    connection = await _connect()
    try:
        # Bounded per client before any connector code runs (the status hook below included).
        views = await _bump_limit(connection, _limit_key("connector-page-view", request), 60)
        if views > PAGE_VIEWS_PER_MINUTE:
            return {"products": {str(product_id): _unranked("rate_limited") for product_id in ids}}
        before = await page_product_statuses(connection, connector_id, ids)
        candidates = [product_id for product_id in ids
                      if before[str(product_id)]["status"] == "eligible"]
        if not candidates:
            return {"products": before}
        try:
            admitted = await _admit_refresh(connection, connector_id, request, candidates, page=True)
        except HTTPException as exc:
            if exc.status_code != 429:
                raise
            admitted = []
        if admitted is None:
            return {"products": {str(product_id): _unranked("disabled") for product_id in ids}}
        outcomes = {}
        for product_id in admitted:
            outcomes[str(product_id)] = await enqueue_installed(connection, connector_id, product_id)
        # Nothing queued (budget spent): the statuses read above still hold.
        after = dict(before) if not admitted else await page_product_statuses(connection, connector_id, ids)
        reported = {str(product_id): before[str(product_id)]["status"] for product_id in ids}
        reported.update(outcomes)
        reported.update({str(product_id): "rate_limited" for product_id in candidates[len(admitted):]})
        await _journal_queue(connection, connector_id, "page", reported)
        for product_id in candidates[len(admitted):]:
            after[str(product_id)] = _unranked("rate_limited")
        for key, outcome in outcomes.items():
            if after[key]["status"] == "eligible":
                after[key] = _unranked(outcome)
        return {"products": after}
    finally:
        await connection.close()


@router.post("/{connector_id}/products/{product_id}/refresh")
async def request_connector_refresh(connector_id: str, product_id: int, request: Request):
    _secure_write(request)
    if product_id <= 0:
        raise HTTPException(status_code=422, detail="Produit invalide.")
    connection = await _connect()
    try:
        if await _admit_refresh(connection, connector_id, request, [product_id]) is None:
            return {"status": "disabled"}
        status = await enqueue_installed(connection, connector_id, product_id)
        await _journal_queue(connection, connector_id, "single", {str(product_id): status})
        return {"status": status}
    finally:
        await connection.close()


async def _journal_worker_failure(connector_id: str, exc: Exception) -> None:
    """At most one journal line per connector every ten minutes, whatever the retry rate."""
    if not logbook.allow_every(f"connector-worker:{connector_id}", 600):
        return
    try:
        connection = await _connect()
        try:
            await logbook.log_event(connection, "connector.worker.failed", connector=connector_id,
                                    error=exc.__class__.__name__)
        finally:
            await connection.close()
    except Exception as failure:  # the journal must not stop the worker
        logger.warning("Connector failure not journaled: %s", failure.__class__.__name__)


async def connector_worker() -> None:
    while True:
        try:
            connection = await _connect()
            try:
                rows = await connection.fetch(
                    "SELECT store_id,connector_id,commit_sha FROM v2_connector_installations WHERE enabled AND kind='server'")
            finally:
                await connection.close()
            for row in rows:
                try:
                    module = await _installed_module(row["store_id"], row["connector_id"], row["commit_sha"])
                    await module.process_one()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.exception("Connector %s worker deferred", row["connector_id"])
                    await _journal_worker_failure(row["connector_id"], exc)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Connector worker deferred")
        await asyncio.sleep(15)
