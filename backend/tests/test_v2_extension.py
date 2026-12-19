"""Contract between the browser, pinned connector packages, and the shared basket cache."""
import asyncio
import json
import subprocess

import httpx
import pytest
import pytest_asyncio
from app.api.v2 import auth, basket, connector_stores, extension
from app.db.v2_migrations import connect_v2
from app.main_v2 import app
from app.services import v2_connector_stores as service
from conftest import disposable_database, requires_v2_db

WRITE = {"origin": "https://test", "x-test-user": "1"}
OTHER = {**WRITE, "x-test-user": "2"}
STORE = "/api/v2/connector-stores"
PLAN = "/api/v2/extension/plan"
READ = "/api/v2/extension/readings"
CLIENT = {"connector_id": "demo", "version": "1.0.0", "revision": "a" * 40}


def package(root, version="1.0.0"):
    directory = root / "connectors/demo/extension"
    directory.mkdir(parents=True)
    (directory / "secret.json").write_text("private")
    (directory / "worker.js").write_text("// worker " + version)
    (directory / "bridge.js").write_text("// bridge")
    (directory / "manifest.json").write_text(json.dumps({
        "manifest_version": 3, "version": version, "name": "Demo", "host_permissions": ["https://retail.example/*"],
        "content_scripts": [], "background": {"service_worker": "worker.js"}}))
    item = {"id": "demo", "type": "extension", "name": "Demo", "version": version, "rollback_supported": True,
            "changelog": [{"version": version, "notes": ["Version de test."]}],
            "extension": {"conflicts": ["legacy"], "files": ["manifest.json", "worker.js", "bridge.js"], "bridge": ["bridge.js"],
                          "adapters": [{"id": "demo", "host": "retail.example", "channel": "drive", "retailer": "Demo"}]}}
    (root / "connector-store.json").write_text(json.dumps({"api": 1, "connectors": [item]}))
    return directory


def test_package_rejects_traversal_symlinks_wildcards_missing_files_and_unknown_types(tmp_path):
    directory = package(tmp_path)
    assert service.validate_catalog(tmp_path)[0]["type"] == "extension"
    path = tmp_path / "connector-store.json"
    original = path.read_text()
    for before, after in (("worker.js", "../secret.js"), ("worker.js", "absent.js"), ('"type": "extension"', '"type": "app"')):
        path.write_text(original.replace(before, after))
        with pytest.raises(ValueError):
            service.validate_catalog(tmp_path)
    path.write_text(original)
    manifest = directory / "manifest.json"
    content = manifest.read_text()
    manifest.write_text(content.replace("https://retail.example/*", "<all_urls>"))
    with pytest.raises(ValueError):
        service.validate_catalog(tmp_path)
    manifest.write_text(content)
    (directory / "worker.js").unlink()
    (directory / "worker.js").symlink_to(directory / "secret.json")
    with pytest.raises(ValueError):
        service.validate_catalog(tmp_path)


@pytest_asyncio.fixture
async def environment(monkeypatch, tmp_path):
    async with disposable_database("v2_ext_") as config:
        async def connect():
            return await connect_v2(config)

        async def current_user(_connection, request):
            if user := request.headers.get("x-test-user"):
                return {"id": int(user), "username": "someone", "role": "confirmed"}

        async def admin(_request):
            return {"id": 1, "role": "admin"}

        for module in (auth, connector_stores, extension):
            monkeypatch.setattr(module, "_connect", connect)
        for module in (connector_stores, service):
            monkeypatch.setattr(module, "store_dir", lambda identifier: tmp_path / str(identifier))
        monkeypatch.setattr(auth, "_current_user", current_user)
        monkeypatch.setattr(connector_stores, "_require_admin", admin)
        monkeypatch.setattr(connector_stores, "load_installed", lambda *_: pytest.fail("extension imported on server"))
        extension._adapters.cache_clear()
        db = await connect()
        try:
            await db.execute("""INSERT INTO v2_users(username,username_key,password_hash,role)
                       VALUES('a','a','test','confirmed'),('b','b','test','confirmed');
                       INSERT INTO v2_connector_stores(name,repository) VALUES('test','test')""")

            async def catalogue(sha, version):
                root = tmp_path / "1" / "revisions" / sha
                package(root, version)
                await db.execute("UPDATE v2_connector_stores SET catalog=$1::jsonb,fetched_commit=$2",
                                 json.dumps(service.validate_catalog(root)), sha)

            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://test",
                                         headers=WRITE) as client:
                async def change(action, previous=None, expected=None):
                    res = await client.put(STORE + "/1/connectors/demo", json={
                        "action": action, "expected_installed_commit": previous, "expected_commit": expected})
                    assert res.status_code == 200, res.text

                await catalogue(CLIENT["revision"], CLIENT["version"])
                await change("install", expected=CLIENT["revision"])
                yield db, client, catalogue, change
        finally:
            await db.close()
            extension._adapters.cache_clear()


@requires_v2_db
@pytest.mark.asyncio
async def test_dev_catalogue_is_explicit_and_never_switches_an_installation(environment, monkeypatch, tmp_path):
    _, client, _, _ = environment
    url = STORE + "/1/refresh"
    dev_url = url + "?branch=dev"
    monkeypatch.setattr(connector_stores, "_dev", lambda: False)
    assert not (await client.get(STORE)).json()["stores"][0]["can_fetch_dev"]
    assert (await client.post(dev_url)).status_code == 403
    monkeypatch.setattr(connector_stores, "_dev", lambda: True)
    assert (await client.post(url + "?branch=other")).status_code == 422

    source = tmp_path / "source"
    source.mkdir()

    def git(*args):
        return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com",
                                        "-c", "commit.gpgSign=false", *args], cwd=source, text=True).strip()

    git("init", "--quiet", "-b", "stable")
    (source / "connector-store.json").write_text(json.dumps({"api": 1, "connectors": []}))
    git("add", ".")
    git("commit", "--quiet", "-m", "stable catalogue")
    stable = git("rev-parse", "HEAD")
    monkeypatch.setattr(service, "repository_url", lambda _: (source.as_uri(), source.as_uri()))
    assert (await client.post(dev_url)).status_code == 422
    assert (await client.get(STORE)).json()["stores"][0]["fetched_commit"] == CLIENT["revision"]

    git("switch", "--quiet", "-c", "dev")
    package(source, "1.1.0")
    git("add", ".")
    git("commit", "--quiet", "-m", "development catalogue")
    dev = git("rev-parse", "HEAD")
    git("switch", "--quiet", "stable")
    result = await client.post(dev_url)
    assert result.status_code == 200, result.text
    store = result.json()["stores"][0]
    assert store["can_fetch_dev"] and store["fetched_commit"] == dev
    assert store["catalog"][0]["version"] == "1.1.0"
    assert (await client.post(url)).json()["stores"][0]["fetched_commit"] == stable
    assert (await client.get(STORE + "/demo/extension")).json()["revision"] == CLIENT["revision"]


@requires_v2_db
@pytest.mark.asyncio
async def test_extension_lifecycle_and_permissions(environment):
    db, client, catalogue, change = environment
    old, new = CLIENT["revision"], "b" * 40
    url = STORE + "/demo/extension"
    versions = (await client.get(STORE + "/versions")).json()["connectors"]
    assert versions[0]["type"] == "extension"
    await catalogue(new, "1.1.0")
    result = (await client.get(url)).json()
    assert result["revision"] == old
    assert set(result["files"]) == {"manifest.json", "worker.js", "bridge.js"}
    assert (await client.get(url + "?bookmarklet=true")).status_code == 404
    assert (await client.get(url, headers={"authorization": "Bearer x"})).status_code == 403
    assert (await client.get(STORE + "/1/connectors/demo/settings")).status_code == 404
    assert (await client.post(STORE + "/demo/products/refresh", json={"product_ids": [1]})).json() == {"products": {"1": "disabled"}}
    await change("update", old, new)
    assert (await client.get(url)).json()["version"] == "1.1.0"
    assert (await client.post(PLAN, json={**CLIENT, "store_ids": [1], "product_ids": [1]})).status_code == 409
    await change("rollback", new)
    assert (await client.get(url)).json()["version"] == "1.0.0"
    await change("disable", old)
    assert (await client.get(url)).status_code == 404
    await db.execute("INSERT INTO v2_connector_installations(connector_id,store_id,version,commit_sha) "
                     "VALUES('legacy',1,'0.1.0',$1)", old)
    res = await client.put(STORE + "/1/connectors/demo", json={"action": "enable", "expected_installed_commit": old})
    assert res.status_code == 409 and "legacy" in res.text
    await db.execute("DELETE FROM v2_connector_installations WHERE connector_id='legacy'")
    await change("enable", old)
    assert (await client.get(url)).status_code == 200
    assert (await client.delete(STORE + "/1/connectors/demo")).is_success
    assert (await client.get(url)).status_code == 404


async def seed(db):
    await db.execute("""
        INSERT INTO v2_retailers(code,name) VALUES('demo','Demo'),('other','Other');
        INSERT INTO v2_stores(retailer_id,name,city,postal_code,external_store_id,osm_id)
        VALUES(1,'Demo A','Lyon','69001','a',1),(1,'Demo B','Lyon','69001','b',2),
              (2,'Other','Lyon','69001','a',3),(1,'Unknown','Lyon','69001',NULL,4);
        INSERT INTO v2_products(data) VALUES('{"ean":"3560070328888","name":"A"}'),
            ('{"ean":"7613039830727","name":"B"}'),('{"ean":"3270190008262","name":"C"}'),('{"name":"D"}');
        INSERT INTO v2_price_observations(product_id,retailer_id,store_id,source,price,observed_at,sales_channel)
            VALUES(2,1,1,'manual',3.6,now() - interval '1 day','drive');
        SELECT v2_mark_store_product_discontinued(3,1,'drive');
    """)


@requires_v2_db
@pytest.mark.asyncio
async def test_client_plan_reservations_and_shared_cache(environment):
    db, client, _, change = environment
    await seed(db)
    plan = {**CLIENT, "product_ids": [4, 3, 2, 1, 1, 999], "store_ids": [1, 3, 4]}
    for headers in ({"authorization": "Bearer invalid"}, {"x-test-user": ""}, {"origin": "https://foreign.example"}):
        assert (await client.post(PLAN, json=plan, headers=headers)).status_code in (401, 403)
    for stores in ([], [3], [4], [999]):
        assert (await client.post(PLAN, json={**plan, "store_ids": stores})).json() == {"job": None}
    assert (await client.post(PLAN, json={**plan, "product_ids": [0]})).status_code == 422
    first, second = await asyncio.gather(*(client.post(PLAN, json=plan) for _ in range(2)))
    jobs = [r.json()["job"] for r in (first, second)]
    assert jobs.count(None) == 1
    job = next(item for item in jobs if item)
    assert job["store_id"] == 1 and job["store_key"] == "a"
    assert [item["product_id"] for item in job["items"]] == [1]
    reading = {**CLIENT, **job["items"][0], "store_id": 1, "store_key": "a", "price": 1.99,
               "currency": "EUR", "available": True}
    for invalid in ({"price": -1}, {"price": 1.234}, {"currency": "USD"}, {"outcome": "not_sold"}):
        assert (await client.post(READ, json={**reading, **invalid})).status_code == 422
    for invalid in ({"ean": "7613039830727"}, {"store_id": 2}, {"store_key": "b"}, {"product_id": 3}):
        assert (await client.post(READ, json={**reading, **invalid})).status_code == 409
    assert (await client.post(READ, json=reading, headers=OTHER)).status_code == 409
    assert (await client.post(READ, json=reading)).status_code == 201
    assert (await client.post(READ, json=reading)).status_code == 409
    assert (await client.post(PLAN, json=plan, headers=OTHER)).json() == {"job": None}
    other = (await client.post(PLAN, json={**plan, "store_ids": [1, 2]}, headers=OTHER)).json()["job"]
    assert other["store_id"] == 2 and other["store_key"] == "b"
    prices = (await basket._latest_prices(db, [1]))[1]["latest_by_store"]
    assert len(prices) == 1 and prices[0]["source_provider"] == "browser_extension" and prices[0]["price"] == "1.99"
    assert await db.fetchval("SELECT count(*) FROM v2_price_observations WHERE product_id=1") == 0
    # A trusted observation reported late supersedes even a more recent provisional price.
    trusted = await db.fetchval("""INSERT INTO v2_price_observations
        (product_id,retailer_id,store_id,source,price,observed_at,sales_channel)
        VALUES(1,1,1,'manual',2.24,now()-interval '1 day','drive') RETURNING id""")
    prices = (await basket._latest_prices(db, [1]))[1]["latest_by_store"]
    assert len(prices) == 1 and prices[0]["id"] == trusted
    await db.execute("DELETE FROM v2_price_observations WHERE id=$1", trusted)
    await change("disable", CLIENT["revision"])
    assert not (await basket._latest_prices(db, [1]))[1]["latest_by_store"]
    assert (await client.post(PLAN, json=plan)).status_code == 409
    await change("enable", CLIENT["revision"])
    await db.execute("UPDATE v2_extension_prices SET expires_at=now()-interval '1 minute'")
    assert not (await basket._latest_prices(db, [1]))[1]["latest_by_store"]
    assert (await client.post(PLAN, json=plan, headers=OTHER)).json()["job"] is not None


@requires_v2_db
@pytest.mark.asyncio
async def test_budget_and_cancellation_only_apply_to_reserved_items(environment, monkeypatch):
    db, client, _, _ = environment
    await seed(db)
    monkeypatch.setattr(extension, "DAILY_READINGS", 1)
    plan = {**CLIENT, "product_ids": [1], "store_ids": [1]}
    job = (await client.post(PLAN, json=plan)).json()["job"]
    release = {"leases": [job["items"][0]["lease"]]}
    await client.post("/api/v2/extension/release", json=release, headers=OTHER)
    assert (await client.post(PLAN, json=plan)).json() == {"job": None}
    assert (await client.post("/api/v2/extension/release", json=release)).is_success
    assert (await client.post(PLAN, json=plan)).status_code == 429
    assert (await client.post(PLAN, json=plan, headers=OTHER)).json()["job"] is not None
