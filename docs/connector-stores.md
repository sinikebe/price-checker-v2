# Connector stores (V2)

A store is a GitHub repository added by an administrator in **Settings → Connector stores**. The backend fetches it; the browser never handles Git or a deploy key. Only `https://github.com/owner/repo` URLs are accepted. For a private repository, paste an existing unencrypted OpenSSH private key or generate a new key in Settings and add the displayed public key to that repository as a **read-only GitHub deploy key**. Each private store needs its own key. The key is stored under the instance's `/state/connector-stores/<store-id>/deploy-key`, outside the source checkout and database, with mode `0600`; the API never returns it. GitHub's Ed25519 host key is pinned.

By default a refresh reads the repository’s default branch. On a development instance (`APP_ENV=dev`) an administrator can also choose **Récupérer le catalogue dev** for a single refresh. The API accepts only `?branch=dev` for this option. A missing branch leaves the previous catalogue intact. Verify the displayed commit before installing or updating a connector. Refreshing alone never changes an installation.

The repository root contains `connector-store.json`:

```json
{
  "api": 1,
  "connectors": [{
    "id": "example",
    "name": "Example retailer",
    "version": "0.1.0",
    "changelog": [{"version": "0.1.0", "notes": ["First working release."]}]
  }]
}
```

Each server connector (the default type) supplies `connectors/<id>/entry.py` with `async enqueue(connection, product_id) -> str` and `async process_one() -> None`. It may also export `async setup(connection) -> None`, run transactionally on installation and update to create or migrate its own tables in the `v2_connectors` schema. The bundled database grants the limited application role `CREATE` only within that schema; external database administrators must grant the corresponding privilege to their runtime role. The entry may use relative imports from its directory. The application does not install third-party dependencies from the store: dependencies must be provided by the backend image. A connector can access the backend environment and database; install only trusted code.
An optional `async resume(connection) -> None` hook runs transactionally when an administrator enables a disabled installation. A connector that stops itself after failures can preserve its queue, mark its installation disabled, and clear its internal pause in this hook. A failed hook leaves the installation disabled.

The core calls `process_one()` of each enabled server installation in turn, about every 15 seconds. A connector sets its own pace and returns at once when nothing is due; a slow call delays the connectors after it. The legacy API still accepts up to 50 products per request at `POST /api/v2/connector-stores/<connector-id>/products/refresh`, and a single product can be sent to `POST /api/v2/connector-stores/<connector-id>/products/<product-id>/refresh`. For basket requests the core calls the optional `async enqueue_basket(connection, product_id) -> str` instead of `enqueue` when the entry exports it, so a connector can serve products a shopper is waiting for before its other queued work; the single-product route always uses `enqueue`. The string a hook returns is passed to the client. The core itself reports `disabled` (the connector is not installed or not enabled), `unavailable` (its code cannot be loaded) and `rate_limited`.

A settings field may have `"type": "secret"` (for example an API key bought from a third-party service). It is write-only: the browser sends it as a short string (256 characters at most), an empty string means "keep the stored one", and the core removes the value of every secret field from what `settings_read` returns, whatever the connector put there; the field may carry `"configured": true` so the form can say that a key is stored. The connector stores it in its own tables (so it is part of database backups) and must never log it.

Demand is bounded per product, not per request. Each product costs one unit of two hourly budgets, 6 per client and 12 per connector (`CLIENT_REFRESH_REQUESTS_PER_HOUR` and `REFRESH_REQUESTS_PER_HOUR` in `connector_stores.py`), however many products a request carries. A batch is admitted in order while both budgets last and its remaining products are returned as `rate_limited`; the request is refused with HTTP 429 only when no product fits. A refused product is not charged.

A product the retailer no longer sells at the connector's store is not a failure and must not count as one. The core keeps that fact per product, store and sales channel, and a connector uses three SQL functions: `v2_store_product_held(product_id, store_id, channel)` (true while the product is withdrawn and the administrators' re-check delay, 30 days by default, has not passed), `v2_mark_store_product_discontinued(...)` and `v2_clear_store_product_status(...)`. A connector skips held products when it queues or picks one, marks the product when the retailer's page says it is gone, and clears the status when it saves a price. Its `setup` should refuse a core without these functions. See `availability.md`.

Price pages can use the optional `async product_statuses(connection, product_ids) -> dict[str, dict]` hook. It must be read-only and return each requested product ID as a string key with `status`, optional positive queue `rank`, and optional `store_name`. The core calls it through `POST /api/v2/connector-stores/<connector-id>/products/status`, which is reserved to administrators; page visits call `POST .../products/page-refresh` for at most 50 products at a time, at most 30 times a minute per client (`PAGE_VIEWS_PER_MINUTE`, counted before any connector code runs). The hook must answer within 5 seconds (`STATUS_HOOK_SECONDS`), or the products are reported `unavailable`. That route calls normal `enqueue` only for products reported `eligible`; it never promotes basket priority. It charges its own, smaller hourly budgets (3 per client and 6 per connector, `CLIENT_PAGE_REFRESH_REQUESTS_PER_HOUR` and `PAGE_REFRESH_REQUESTS_PER_HOUR`), so browsing price pages cannot use up the basket budgets above; products beyond them are returned as `rate_limited`. If the hook raises, the products are reported as `unavailable` and the failure is logged; a malformed answer is refused with HTTP 503. For administrators, the browser polls status while a product is queued or running and reloads displayed prices when it finishes; the site no longer enqueues server work on a page view or basket edit. Connectors without the hook remain usable but do not receive page-triggered requests. Status checks must never fetch retailer pages.

**Fetch** validates the manifest and stages a snapshot without importing code. **Install** verifies the entry and records its exact Git commit. Only server connectors run in the worker. **Disable** prevents new work while preserving historical prices and pending queue data. **Enable** resumes. **Update** first stages and verifies a higher numeric version, then switches the installation row. **Restore previous version** is offered only when the new manifest explicitly sets `"rollback_supported": true`, meaning its author has verified compatibility with the prior version's durable state. **Uninstall** removes the active installation but preserves price observations. Removing a store also uninstalls its connectors and deletes its local key/snapshots; it does not revoke the GitHub deploy key, which the repository owner should remove separately.

The Versions page reports installed connector versions from each pinned snapshot, including the connector's own changelog. The store catalogue displays the fetched revision's changelog before installation. Manifest changes alone never activate code. An installed connector may provide admin-only operational settings via `async settings_read(connection) -> dict` and `async settings_write(connection, expected_revision, values) -> None`. The read hook returns a numeric `revision`, `fields` (boolean or bounded integer descriptors) and `values`, and may add a read-only `status` object. Its optional keys are `pending_count` (queued products), `eligible_count` (products due for a reading outside the queue), `paused_at` (set when the connector paused itself), `consecutive_failures` and `next_run_at`. The panel re-reads the settings every minute while it is open, so keep `settings_read` cheap. The write hook validates every value and the expected revision before updating within the core's transaction. Only the installed, pinned version's hooks run; old versions without these hooks remain usable but have no settings form.

## Browser connectors

Deploy the compatible V2 release before adding an extension to a store's default branch. Earlier cores require an `entry.py` for every connector and reject an entire mixed catalogue.

An extension declares its distributable files and supported outlets in its catalogue entry. Here is a minimal example.

```json
{
  "id": "browser_demo",
  "type": "extension",
  "name": "Basket prices",
  "version": "1.0.0",
  "changelog": [{"version": "1.0.0", "notes": ["Browser pilot."]}],
  "extension": {
    "minimum_version": "1.0.0",
    "conflicts": ["legacy_demo"],
    "files": ["manifest.json", "worker.js", "bridge.js"],
    "bridge": ["bridge.js"],
    "adapters": [{
      "id": "demo", "retailer": "Demo", "host": "shop.example", "channel": "drive",
      "stores": [{"key":"42","name":"Demo Centre","city":"Lyon","postal_code":"69001"}]
    }]
  }
}
```

All assets live under `connectors/<id>/extension/`. Each file is a flat UTF-8 JS, HTML, JSON or CSS file, at most 256,000 bytes. The combined package is limited to 1,000,000 bytes. Symbolic links are refused. The Manifest V3 version must equal the catalogue version. Declare the exact HTTPS hosts of the adapters in `host_permissions` and supply a `background.service_worker` and a list of `content_scripts`, possibly empty. The `permissions` array may contain only `activeTab` and `storage`. Use the smallest possible set. A supplied `background.scripts` list serves Firefox. The core never imports a Python entry or runs hooks for this type.

The installation is pinned separately from the fetched catalogue. The optional `conflicts` list prevents simultaneous activation of competing collectors. For an active extension, a signed-in browser can request the public assets of the package at `GET /api/v2/connector-stores/<id>/extension`. The client builds the ZIP, adds the instance host and injects `instance.js` before the bridge scripts. This file defines `globalThis.PriceCheckerInstance` with `origins` (the list of allowed sites, here only the instance), `origin` (the same address, kept for older packages), `id` and `revision`. Validate the exact origin including the port in the bridge and background handler. Restrict jobs to these identifiers, reject arbitrary URLs and keep all code for fetching or interpreting retailer pages in this store. Every distributed asset can be inspected. Never include secrets.

Each adapter binds the retailer or its group to a channel and host. Without an explicit outlet list, only a store with an external ID can be used. With a list, a matching external ID or an exact name, town and postcode in the absence of that ID is required. An optional `bookmarklet: true` exposes the files `bookmarklet-capture.js` and `capture-retailers.json` separately to the manual capture installer. Keep them out of the automatic extension's file list.

An extension may declare `locator_hosts`, a bounded list of exact HTTPS host names
used only to locate stores in the user's settings. Its manifest permissions must
match the union of adapter hosts and locator hosts; content scripts may only use
these origins. A locator host does not advertise an adapter or make any store
eligible for price collection. Deploy a core supporting this metadata before
publishing such a package: earlier strict catalogue validators reject the new field.

See [the browser protocol and limits](browser-extension.md) for reservation and cache behaviour.
