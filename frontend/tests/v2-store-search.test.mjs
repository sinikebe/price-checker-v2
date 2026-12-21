import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { loadModule } from "./fixtures/react-harness.mjs";

const connector = { connector_id: "demo", version: "1.0.0", revision: "a".repeat(40) };
const target = { adapter: "shop", store_key: "shop1", label: "Magasin test", product_origin: "https://retail.example", channel: "drive" };
const source = { connector, target, key: "demo-shop1" };
const item = { ean: "3560070937059", name: "Mayonnaise", brand: "Test", quantity: "470 g", available: true, price: 1.47, unit_price_label: "3.13 €/kg", url: "https://retail.example/p/mayo" };
const result = { context: { name: "Magasin test", channel: "drive", store_key: "shop1", verified: true }, items: [item], skipped: 0, partial: false };
let connectors = [];
const api = await loadModule("v2-store-search.ts", { "./v2-extension-bridge": { detectExtensions: async () => connectors } });
const plain = value => JSON.parse(JSON.stringify(value));

test("only supported bounded capabilities appear; no store implementation is bundled in the website", async () => {
  assert.deepEqual(api.searchTargets({ version: 2, targets: [target] }), []);
  assert.deepEqual(api.searchTargets({ version: 1, targets: [target, { ...target, product_origin: "javascript:alert(1)" }] }), [target]);
  connectors = [connector, { ...connector, search: { version: 1, targets: [target] } }];
  assert.equal((await api.discoverStoreSearch()).length, 1);
  const source = readFileSync(new URL("../src/v2/V2CataloguePage.tsx", import.meta.url), "utf8");
  assert.ok(!source.includes("V2OffSearch"));
});

test("results require the requested store and mode, valid EAN and same-site URL", () => {
  for (const context of [{ ...result.context, store_key: "other" }, { ...result.context, channel: "delivery" }, { ...result.context, verified: false }])
    assert.throws(() => api.readStoreResult({ ...result, context }, target), /wrong_store/);
  const invalid = [{ ...item, ean: "3560070937058" }, { ...item, ean: "3665468403601", url: "https://foreign.example/p" }, { ...item, available: null }];
  const read = api.readStoreResult({ ...result, items: [item, { ...item, ean: "03560070937059" }, ...invalid] }, target);
  assert.equal(read.items.length, 1); assert.equal(read.skipped, 3);
  assert.equal(read.items[0].price, 1.47);
  assert.equal(api.readStoreResult({ ...result, items: [{ ...item, price: 1.471 }] }, target).items[0].price, null);
});

test("session search keeps delivery separate and never pretends that the store is confirmed", () => {
  const read = api.readStoreResult({ ...result, context: { name: "Session du site", channel: "delivery", verified: false } }, { ...target, channel: "session" });
  assert.equal(read.context.channel, "delivery"); assert.equal(read.context.verified, false);
  assert.deepEqual(plain(api.storeCandidate(item)), { code: item.ean, name: item.name, brand: item.brand, quantity: item.quantity, image: null });
});

test("session results preserve a verified store identity and reject unverifiable/foreign store links", () => {
  const session = { ...target, channel: "session" };
  const context = { ...result.context, channel_verified: true, store_url: "https://retail.example/stores/shop1", identification: "store_url" };
  assert.deepEqual(api.readStoreResult({ ...result, context }, session).context, context);
  for (const changes of [{ store_key: undefined }, { store_url: "https://foreign.example/store" }, { store_url: "https://user:pass@retail.example/store" },
    { store_url: "https://retail.example/store?address=private" }, { channel_verified: false }, { identification: "preparation_label" }])
    assert.throws(() => api.readStoreResult({ ...result, context: { ...context, ...changes } }, session), /invalid_result/);
  const label = { name: "Magasin préparateur", channel: "delivery", channel_verified: true, verified: false, identification: "preparation_label" };
  assert.deepEqual(api.readStoreResult({ ...result, context: label }, session).context, label);
});

function browser(respond) {
  const listeners = new Set(), sent = [];
  globalThis.fetch = () => { throw new Error("Search must not call OFF, a retailer or a write API from the website"); };
  globalThis.window = { location: { origin: "http://127.0.0.1:5173" }, setTimeout, clearTimeout,
    addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn),
    postMessage: (request, to) => { sent.push(request); assert.equal(to, window.location.origin);
      respond(request, (data, origin = to) => [...listeners].forEach(fn => fn({ source: window, origin,
        data: { source: "pc-ext", ...connector, id: request.id, ...data } }))); }
  };
  return { listeners, sent };
}
test("search is read-only and ignores foreign origins, wrong job IDs and old revisions", async () => {
  const b = browser((request, reply) => {
    assert.equal(request.type, "search"); assert.equal(request.query, "mayonnaise nature");
    reply({ type: "search-results", ...result }, "https://foreign.example");
    reply({ type: "search-results", ...result, revision: "b".repeat(40) });
    reply({ type: "search-results", ...result, id: "other" });
    reply({ type: "search-results", ...result });
  });
  assert.equal((await api.searchStore(source, " mayonnaise   nature ", new AbortController().signal)).items.length, 1);
  assert.equal(b.sent.length, 1); assert.equal(b.listeners.size, 0);
});
test("refusals stop immediately and cancellation/timeout remove all listeners", async () => {
  let b = browser((request, reply) => reply({ type: "aborted", reason: "challenge" }));
  await assert.rejects(api.searchStore(source, "mayo", new AbortController().signal), /challenge/);
  assert.equal(b.sent.length, 1);
  b = browser(() => {});
  const controller = new AbortController(); const pending = api.searchStore(source, "mayo", controller.signal);
  controller.abort(); await assert.rejects(pending, /cancelled/);
  assert.deepEqual(b.sent.map(m => m.type), ["search", "cancel"]); assert.equal(b.listeners.size, 0);
  b = browser(() => {});
  await assert.rejects(api.searchStore(source, "mayo", new AbortController().signal, 5), /timeout/);
  assert.equal(b.listeners.size, 0);
  const aborted = new AbortController(); aborted.abort();
  b = browser(() => {}); await assert.rejects(api.searchStore(source, "mayo", aborted.signal), /cancelled/);
  assert.ok(!b.sent.some(m => m.type === "search"));
});
