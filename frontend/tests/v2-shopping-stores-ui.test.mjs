import assert from "node:assert/strict";
import { test } from "node:test";
import { act, fire, h, loadModule, render, settle, startDom } from "./fixtures/react-harness.mjs";

const m = await loadModule("v2-nearby-stores.ts");
const address = { label: "Adresse publique de test", lat: 48, lon: 2, precision: "housenumber" };
const shop = { id: "osm:node:1", lat: 48.01, lon: 2, name: "Magasin Alpha", retailer: "Carrefour", address: "Rue du Test", website: "https://retail.example/a", sourceUrl: "https://www.openstreetmap.org/node/1" };
const prefs = { version: 1, address, radiusKm: 5, selected: [shop], area: { center: address, radiusKm: 5, fetchedAt: "2026-01-01T10:00:00Z", stores: [shop], partial: false } };
const button = name => [...document.querySelectorAll("button")].find(el => el.textContent === name);
async function setup({ initial = prefs, find = async () => ({ stores: [shop], partial: false }), failSave = false } = {}) {
  startDom(); const calls = [], writes = [];
  const values = new Map([[m.shoppingStoresKey(7), JSON.stringify(initial)]]);
  globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem(key, value) { if (failSave) throw new Error("quota"); writes.push(key); values.set(key, value); } };
  const { default: Component } = await loadModule("V2ShoppingStoresSettings.tsx", {
    "react-router-dom": { Link: ({ to, children }) => h("a", { href: to }, children) },
    "./v2-nearby-stores": m,
    "./v2-store-locator": { readOnlineStores: () => ({ query: "" }) },
    "./V2OnlineStoresSettings": { default: () => null },
    "./v2-nearby-stores-api": { locateShoppingAddress: async () => [address], findNearbyStores: async (...args) => { calls.push(args); return find(...args); } },
  });
  const view = await render(h(Component, { userId: 7 })); await settle();
  return { view, calls, writes, values };
}

test("opening preferences restores the saved selection without any geographic request", async () => {
  const s = await setup();
  assert.equal(s.calls.length, 0); assert.equal(s.writes.length, 0);
  assert.match(document.body.textContent, /1 sélectionné/);
  assert.match(document.body.textContent, /Magasin Alpha/);
  assert.match(document.body.textContent, /1,1 km/);
  await s.view.unmount();
});

test("lookup failure preserves existing choices and leaves the UI usable", async () => {
  const s = await setup({ find: async () => { throw new Error("service_unavailable"); } });
  await fire(button("Rechercher les magasins"), "click"); await settle();
  assert.equal(s.calls.length, 1); assert.equal(s.writes.length, 0);
  assert.match(document.body.textContent, /recherche des magasins est indisponible/);
  assert.match(document.body.textContent, /Magasin Alpha/);
  assert.equal(button("Rechercher les magasins").disabled, false);
  await s.view.unmount();
});

test("a cancelled lookup cannot bring back an address the user just removed", async () => {
  let resolve;
  const s = await setup({ find: () => new Promise(done => { resolve = done; }) });
  await fire(button("Rechercher les magasins"), "click");
  await fire(button("Effacer l’adresse"), "click");
  assert.equal(s.calls[0][2].aborted, true);
  await act(async () => resolve({ stores: [shop], partial: false })); await settle();
  const saved = m.readShoppingStores(localStorage, 7);
  assert.equal(saved.address, null); assert.equal(saved.area, null); assert.equal(saved.selected.length, 1);
  assert.match(document.body.textContent, /Distance inconnue/);
  assert.ok(!document.body.textContent.includes("Départ :"));
  await s.view.unmount();
});

test("a storage error is explicit and the last saved address is not presented as removed", async () => {
  const s = await setup({ failSave: true });
  await fire(button("Effacer l’adresse"), "click");
  assert.match(document.body.textContent, /Ce changement n’a pas été conservé/);
  assert.match(document.body.textContent, /Départ : Adresse publique de test/);
  assert.equal(s.writes.length, 0);
  await s.view.unmount();
});

test("a changed preference from another tab cancels an outstanding request and wins over its late result", async () => {
  let resolve;
  const s = await setup({ find: () => new Promise(done => { resolve = done; }) });
  await fire(button("Rechercher les magasins"), "click");
  s.values.set(m.shoppingStoresKey(7), JSON.stringify({ ...m.EMPTY_SHOPPING_STORES }));
  const event = new window.Event("storage"); event.key = m.shoppingStoresKey(7);
  await act(async () => window.dispatchEvent(event));
  assert.equal(s.calls[0][2].aborted, true);
  await act(async () => resolve({ stores: [shop], partial: false })); await settle();
  assert.equal(s.writes.length, 0);
  assert.ok(!document.body.textContent.includes("Magasin Alpha"));
  await s.view.unmount();
});
