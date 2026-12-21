import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule } from "./fixtures/react-harness.mjs";

const m = await loadModule("v2-nearby-stores.ts");
const address = { label: "Point de départ", lat: 48, lon: 2, precision: "housenumber" };
const shop = (id, lat, retailer = "Carrefour") => ({ id: `osm:node:${id}`, lat, lon: 2,
  name: `${retailer} ${id}`, retailer, address: "Adresse publique", website: "https://retail.example/store",
  sourceUrl: `https://www.openstreetmap.org/node/${id}` });
const preferences = (selected = []) => ({ version: 1, address, radiusKm: 5, selected,
  area: { center: { lat: 48, lon: 2 }, radiusKm: 5, fetchedAt: "2026-01-01T10:00:00Z", partial: false, stores: [shop(1, 48.01), shop(2, 48.03), shop(3, 48.005, "U")] } });

test("distances use coordinates, include zero, and distinguish nearby stores of one brand", () => {
  assert.equal(m.distanceKm(address, address), 0);
  assert.ok(Math.abs(m.distanceKm({ lat: 0, lon: 0 }, { lat: 0, lon: 1 }) - 111.195) < .001);
  const grouped = m.storeGroups(preferences());
  assert.deepEqual(grouped.map(g => g.retailer), ["Carrefour", "U"]);
  assert.deepEqual(grouped[0].rows.map(r => r.store.id), ["osm:node:1", "osm:node:2"]);
  assert.ok(grouped[0].rows[0].distance < grouped[0].rows[1].distance);
});

test("reducing the radius keeps selected distant stores and filters other stores locally", () => {
  const p = preferences([shop(2, 48.03)]); p.radiusKm = 2;
  const group = m.storeGroups(p)[0];
  assert.deepEqual(group.rows.map(row => [row.store.id, row.outside, row.selected]), [["osm:node:1", false, false], ["osm:node:2", true, true]]);
  assert.equal(m.storeGroups(p, "", true)[0].rows.length, 1);
  assert.equal(m.storeGroups(p, "absent").length, 0);
  assert.equal(p.selected.length, 1);
});

test("geographic source parsing rejects invalid/closed shops and never invents services or addresses", () => {
  const node = { type: "node", id: 1, lat: 48.01, lon: 2, tags: { shop: "supermarket", name: "Carrefour City", brand: "Carrefour City", website: "javascript:alert(1)" } };
  const result = m.readNearbyStores({ elements: [node, node,
    { ...node, id: 2, tags: { ...node.tags, disused: "yes" } },
    { ...node, id: 3, lat: 89 }, { ...node, id: 4, lat: null },
    { type: "way", id: 5, center: { lat: 48.02, lon: 2 }, tags: { shop: "convenience", brand: "U Express", "addr:street": "Rue du Test" } },
    { ...node, id: 6, tags: { ...node.tags, shop: "clothes" } },
  ] }, address, 5);
  assert.equal(result.stores.length, 2);
  assert.equal(result.stores[0].retailer, "Carrefour"); assert.equal(result.stores[0].website, "");
  assert.equal(result.stores[0].address, ""); assert.equal(result.stores[0].supports_delivery, undefined);
  assert.equal(result.stores[1].retailer, "U"); assert.equal(result.stores[1].sourceUrl, "https://www.openstreetmap.org/way/5");
  assert.throws(() => m.readNearbyStores({ elements: [node], remark: "runtime error" }, address, 5), /stores_response/);
  assert.equal(m.readNearbyStores({ elements: Array(1001).fill(node) }, address, 5).partial, true);
});

test("local preferences are bounded and isolated between accounts and visitor space", () => {
  const values = new Map(), storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  m.writeShoppingStores(storage, 3, preferences([shop(1, 48.01)]));
  assert.equal(m.readShoppingStores(storage, 3).selected.length, 1);
  assert.equal(m.readShoppingStores(storage, 30).address, null);
  assert.equal(m.readShoppingStores(storage, null).address, null);
  assert.equal(values.size, 1);
  assert.equal(m.cleanShoppingStores({ ...preferences(), version: 99 }).address, null);
  assert.equal(m.cleanShoppingStores({ ...preferences(), address: { ...address, lat: Infinity } }).area, null);
  assert.equal(m.cleanShoppingStores({ ...preferences(), address: { ...address, lat: 49 } }).area, null);
  assert.equal(m.cleanShoppingStores(preferences(Array.from({ length: 220 }, (_, i) => shop(i + 1, 48.01)))).selected.length, 200);
  assert.throws(() => m.writeShoppingStores({ ...storage, setItem() { throw new Error("quota"); } }, 3, preferences()), /quota/);
});

test("French address candidates keep their precision and reject missing coordinates and non-French postcode", () => {
  const feature = { geometry: { type: "Point", coordinates: [2, 48] }, properties: { label: "Adresse test", postcode: "78600", type: "street" } };
  assert.deepEqual(m.readAddresses({ features: [feature, { ...feature, geometry: {} }, { ...feature, properties: { ...feature.properties, postcode: "XYZ" } }] }), [
    { label: "Adresse test", lat: 48, lon: 2, precision: "street" },
  ]);
  assert.equal(m.publicWebsite("https://user:password@example.org"), "");
  assert.equal(m.retailerLabel("Intermarché Express", ""), "Intermarché");
  assert.equal(m.retailerLabel("U Express", ""), "U");
  assert.equal(m.retailerLabel("", "Épicerie familiale"), "Autres magasins");
});

test("geographic lookups are explicit, bounded and do not send account cookies or write to the app", async () => {
  const api = await loadModule("v2-nearby-stores-api.ts", { "./v2-nearby-stores": m });
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => String(url).includes("geopf") ? { features: [] } : { elements: [] } };
  };
  try {
    assert.equal(calls.length, 0);
    await api.locateShoppingAddress("Adresse publique test", new AbortController().signal);
    await api.findNearbyStores(address, 5, new AbortController().signal);
    assert.equal(calls.length, 2);
    for (const { options } of calls) { assert.equal(options.credentials, "omit"); assert.equal(options.referrerPolicy, "no-referrer"); assert.equal(options.cache, "no-store"); }
    assert.match(calls[0].url, /^https:\/\/data\.geopf\.fr\/geocodage\/search\?/);
    assert.equal(calls[1].url, "https://overpass.openstreetmap.fr/api/interpreter");
    assert.ok(!calls[1].options.body.toString().includes("Adresse"));
    await assert.rejects(api.findNearbyStores(address, 999, new AbortController().signal), /invalid_area/);
    assert.equal(calls.length, 2);
    globalThis.fetch = async () => { calls.push(1); return { ok: false, status: 429 }; };
    await assert.rejects(api.findNearbyStores(address, 5, new AbortController().signal), /rate_limited/);
    assert.equal(calls.length, 3); // no automatic retry
  } finally { globalThis.fetch = original; }
});
