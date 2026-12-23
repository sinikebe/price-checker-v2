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
const locator = await loadModule("v2-store-locator.ts");
const api = await loadModule("v2-store-search.ts", { "./v2-extension-bridge": { detectExtensions: async () => connectors }, "./v2-store-locator": locator });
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

test('saved-store targets use only the correct account, retailer, identity and channel, without the home address', async () => {
  const cap = { ...target, store_key: 'settings', selection: 'saved_store', resolve_products: true };
  const selected = { target: { adapter: 'shop', label: 'Shop', channel: 'drive', site_origin: target.product_origin },
    store: { key: 'uuid1', name: 'Point A', address: '78800 Houilles', distance_km: 1, services: ['Drive'], channel: 'drive', identification: 'store_id' },
    source_url: target.product_origin + '/stores', originAddress: 'Private home address' };
  const capabilities = [{ ...connector, search: { version: 1, targets: [cap] } }];
  assert.equal(api.sourcesForStores(capabilities, []).length, 0);
  const found = api.sourcesForStores(capabilities, [selected, { ...selected, target: { ...selected.target, channel: 'delivery' } }, { ...selected, store: { ...selected.store, identification: 'name_address' } }]);
  assert.equal(found.length, 1); assert.equal(found[0].target.store_key, 'uuid1'); assert.equal(found[0].store.address, '78800 Houilles');
  assert.ok(!JSON.stringify(found).includes('Private home'));
  connectors = capabilities;
  globalThis.localStorage = { getItem: key => key === locator.onlineStoresKey(7) ? JSON.stringify({ version: 1, query: '', selected: [selected], result: null }) : null };
  assert.equal((await api.discoverStoreSearch(7)).length, 1); assert.equal((await api.discoverStoreSearch(8)).length, 0); assert.equal((await api.discoverStoreSearch()).length, 0);
});
test('a merchant reference may defer EAN resolution only for an explicitly capable source', () => {
  const deferred = { ...item, ean: '', reference: 'C1' }, capable = { ...target, resolve_products: true };
  assert.equal(api.readStoreResult({ ...result, items: [deferred] }, target).items.length, 0);
  assert.equal(api.readStoreResult({ ...result, items: [deferred] }, capable).items[0].reference, 'C1');
  assert.throws(() => api.storeCandidate(deferred), /missing_ean/);
  for (const ean of [null, '123456789012345', 'invalid']) assert.equal(api.readStoreResult({ ...result, items: [{ ...deferred, ean }] }, capable).items.length, 0);
  const variants = { ...deferred, ean_options: ['3596710545766', '8715700421957'] };
  assert.equal(api.readStoreResult({ ...result, items: [variants] }, capable).items[0].ean_options.length, 2);
  assert.equal(api.readStoreResult({ ...result, items: [{ ...variants, ean_options: ['464708', item.ean] }] }, capable).items.length, 0);
  assert.equal(api.readStoreResult({ ...result, items: [{ ...variants, ean_options: [item.ean, '0' + item.ean] }] }, capable).items.length, 0);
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

test('a saved store catalogue distinguishes offered services from a confirmed checkout mode', () => {
  const saved = { ...target, selection: 'saved_store' };
  const context = { ...result.context, identification: 'store_id', channel_verified: false, catalogue_channels: ['drive', 'delivery'] };
  assert.deepEqual(api.readStoreResult({ ...result, context }, saved).context, context);
  for (const changes of [{ catalogue_channels: [] }, { catalogue_channels: ['drive', 'drive'] }, { catalogue_channels: ['delivery'] },
    { catalogue_channels: ['in_store'] }, { catalogue_channels: 'drive' }, { channel_verified: true }, { verified: false }, { identification: 'delivery_area' }])
    assert.throws(() => api.readStoreResult({ ...result, context: { ...context, ...changes } }, saved));
  assert.throws(() => api.readStoreResult({ ...result, context }, target));
  assert.throws(() => api.readStoreResult({ ...result, context: { ...context, store_key: 'another' } }, saved), /wrong_store/);
  const delivery = { ...saved, channel: 'delivery' };
  assert.equal(api.readStoreResult({ ...result, context: { ...context, channel: 'delivery' } }, delivery).items[0].price, item.price);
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

test('resolving a card verifies the same reference, URL, store and EAN before it can be selected', async () => {
  const resolved = { ...item, reference: 'C1' }, selectedSource = { ...source, target: { ...target, resolve_products: true }, store: { name: 'Point A', address: '78800 Houilles' } };
  const b = browser((request, reply) => reply({ type: 'search-results', ...result, items: [resolved] }));
  assert.equal((await api.resolveStoreProduct(selectedSource, { ...resolved, ean: '' }, new AbortController().signal, result.context)).ean, item.ean);
  assert.equal(b.sent[0].type, 'resolve-product'); assert.equal(b.sent[0].store.address, '78800 Houilles');
  browser((request, reply) => reply({ type: 'search-results', ...result, items: [{ ...resolved, reference: 'other' }] }));
  await assert.rejects(api.resolveStoreProduct(selectedSource, { ...resolved, ean: '' }, new AbortController().signal, result.context), /wrong_product/);
});

test('a session product resolution cannot replace offers under the previous store or mode', async () => {
  const session = { ...source, target: { ...target, channel: 'session', resolve_products: true } };
  const resolved = { ...item, reference: 'C1' };
  for (const change of [{ name: 'Point B', store_key: 'other' }, { channel: 'delivery' }]) {
    browser((_, reply) => reply({ type: 'search-results', ...result, context: { ...result.context, ...change }, items: [{ ...resolved, price: 9 }] }));
    await assert.rejects(api.resolveStoreProduct(session, { ...resolved, ean: '' }, new AbortController().signal, result.context), /context_changed/);
  }
});
test('drive and delivery sources and results stay separate even for identical EANs', async () => {
  const area = { city: 'Paris', postcode: '75001' };
  const deliveryTarget = { ...target, selection: 'saved_store', channel: 'delivery', store_key: 'delivery-paris' };
  const deliverySource = { ...source, target: deliveryTarget, store: { name: 'Livraison Paris', address: '75001 Paris', delivery_area: area } };
  const deliveryContext = { name: 'Livraison Paris', channel: 'delivery', verified: false, channel_verified: true, store_key: deliveryTarget.store_key, identification: 'delivery_area', delivery_area: area };
  const response = { ...result, context: deliveryContext, items: [{ ...item, price: 1.77 }] };
  assert.equal(api.readStoreResult(response, deliveryTarget).items[0].price, 1.77);
  assert.throws(() => api.readStoreResult(result, deliveryTarget), /wrong_store/);
  assert.throws(() => api.readStoreResult(response, target), /wrong_store/);
  for (const bad of [{ verified: true }, { channel_verified: false }, { delivery_area: undefined }, { store_url: target.product_origin + '/stores/a' }])
    assert.throws(() => api.readStoreResult({ ...response, context: { ...deliveryContext, ...bad } }, deliveryTarget));
  const caps = [{ ...connector, search: { version: 1, targets: [{ ...target, selection: 'saved_store' }, deliveryTarget] } }];
  const saved = channel => ({ target: { adapter: 'shop', channel, site_origin: target.product_origin }, store: channel === 'drive'
    ? { key: 'same', name: 'Drive Paris', address: 'Paris', identification: 'store_id' }
    : { key: 'same', name: 'Livraison Paris', address: '75001 Paris', identification: 'delivery_area', delivery_area: area } });
  const sources = api.sourcesForStores(caps, [saved('drive'), saved('delivery')]);
  assert.equal(sources.length, 2); assert.notEqual(sources[0].key, sources[1].key);
  assert.equal(sources[0].store.delivery_area, undefined); assert.deepEqual(sources[1].store.delivery_area, area);
  browser((request, reply) => { if (request.type === 'search') { assert.equal(request.channel, 'delivery'); reply({ type: 'search-results', ...response }); } });
  assert.equal((await api.searchStore(deliverySource, 'mayonnaise', new AbortController().signal)).items[0].price, 1.77);
  browser((_, reply) => reply({ type: 'search-results', ...response, context: { ...deliveryContext, delivery_area: { city: 'Paris', postcode: '75002' } } }));
  await assert.rejects(api.searchStore(deliverySource, 'mayonnaise', new AbortController().signal), /wrong_store/);
});
test('saved choices with the same name are told apart by their address', () => {
  const caps = [{ ...connector, search: { version: 1, targets: ['drive', 'delivery'].map(channel => ({ ...target, selection: 'saved_store', channel })) } }];
  const area = (postcode, city) => ({ target: { adapter: 'shop', channel: 'delivery', site_origin: target.product_origin },
    store: { key: `area-${postcode}`, name: `Livraison ${city}`, address: `${postcode} ${city}`, identification: 'delivery_area', delivery_area: { city, postcode } } });
  const outlet = (key, address) => ({ target: { adapter: 'shop', channel: 'drive', site_origin: target.product_origin }, originAddress: 'Private home address',
    store: { key, name: 'Point A', address, identification: 'store_id' } });
  const labels = api.sourcesForStores(caps, [outlet('1', '1 rue A 69001 Lyon'), outlet('2', '2 rue B 69002 Lyon'), area('75001', 'Paris'), area('75020', 'Paris')]).map(source => source.target.label);
  assert.deepEqual(labels, ['Point A · Drive, 1 rue A 69001 Lyon', 'Point A · Drive, 2 rue B 69002 Lyon',
    'Livraison Paris · Livraison, 75001 Paris', 'Livraison Paris · Livraison, 75020 Paris']);
});
test('unreadable saved stores do not take away the targets that need none', async () => {
  connectors = [{ ...connector, search: { version: 1, targets: [target, { ...target, store_key: 'settings', selection: 'saved_store' }] } }];
  for (const getItem of [() => '{truncated', () => { throw new Error('denied'); }]) {
    globalThis.localStorage = { getItem };
    assert.deepEqual((await api.discoverStoreSearch(7)).map(source => source.target.label), ['Magasin test']);
  }
  delete globalThis.localStorage;
  assert.equal((await api.discoverStoreSearch(7)).length, 1);
});
test('a saved physical store refuses an answer about a delivery area', async () => {
  const saved = { ...source, target: { ...target, selection: 'saved_store', channel: 'delivery' }, store: { name: 'Point A', address: '69001 Lyon' } };
  const outlet = { ...result.context, channel: 'delivery', channel_verified: true, identification: 'store_id' };
  browser((_, reply) => reply({ type: 'search-results', ...result, context: outlet }));
  assert.equal((await api.searchStore(saved, 'mayonnaise', new AbortController().signal)).items.length, 1);
  browser((_, reply) => reply({ type: 'search-results', ...result, context: { ...outlet, verified: false, identification: 'delivery_area', delivery_area: { city: 'Paris', postcode: '75001' } } }));
  await assert.rejects(api.searchStore(saved, 'mayonnaise', new AbortController().signal), /wrong_store/);
});
