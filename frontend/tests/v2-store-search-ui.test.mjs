import assert from "node:assert/strict";
import { test } from "node:test";
import { act, fire, h, loadModule, render, settle, startDom } from "./fixtures/react-harness.mjs";

const source = { key: "shop", target: { label: "Magasin test" } };
const item = { ean: "3560070937059", name: "Mayonnaise", brand: "Test", quantity: "470 g", available: true, price: 1.47, unit_price_label: "3.13 €/kg", url: "https://retail.example/p" };
const result = { context: { name: "Session test", channel: "delivery", verified: false }, items: [item], partial: false, skipped: 0 };
const button = name => [...document.querySelectorAll("button")].find(el => el.textContent === name);
async function setup(search = async () => result, sources = [source]) {
  startDom(); const calls = [], choices = [], selected = new Set(); let released = 0;
  const selection = { locked: false, selected: p => selected.has(p.ean), choose: (p, checked) => { choices.push(p); p.forEach(row => checked ? selected.add(row.ean) : selected.delete(row.ean)); }, beginCollection: () => () => released++ };
  const { default: Component } = await loadModule("V2StoreSearch.tsx", {
    "react-router-dom": { Link: ({ to, children }) => h("a", { href: to }, children) },
    "./v2-store-search": { discoverStoreSearch: async () => sources, storeCandidate: p => p,
      searchProblem: e => e.message, searchStore: async (...args) => { calls.push(args); return search(...args); } }
  });
  const view = await render(h(Component, { query: "mayonnaise", selection })); await settle();
  return { Component, view, selection, calls, choices, released: () => released };
}
test("no automatic store request; empty detection gives a concrete update instruction", async () => {
  const s = await setup(undefined, []);
  assert.equal(s.calls.length, 0); assert.match(document.body.textContent, /Aucune extension compatible/);
  assert.ok(!button("Chercher dans ce magasin")); await s.view.unmount();
});
test("explicit search displays session mode, pack and unit price without publishing them", async () => {
  const s = await setup();
  assert.equal(s.calls.length, 0); await fire(button("Chercher dans ce magasin"), "click"); await settle();
  assert.match(document.body.textContent, /Livraison/); assert.match(document.body.textContent, /magasin précis n’a pas été confirmé/);
  assert.match(document.body.textContent, /3.13 €/); assert.match(document.body.textContent, /470 g/);
  await fire(button("Épingler les 1 résultats affichés"), "click");
  assert.equal(s.choices[0][0].ean, item.ean); assert.equal(s.released(), 1);
  await s.view.update(h(s.Component, { query: "moutarde", selection: s.selection }));
  assert.ok(!document.body.textContent.includes("3.13 €/")); assert.equal(s.calls.length, 1);
  assert.ok(s.selection.selected(item)); await s.view.unmount();
});
test("late results from a cancelled query do not replace the new query", async () => {
  let resolve;
  const s = await setup(() => new Promise(done => { resolve = done; }));
  await fire(button("Chercher dans ce magasin"), "click");
  await s.view.update(h(s.Component, { query: "skyr", selection: s.selection }));
  assert.ok(s.calls[0][2].aborted);
  await act(async () => resolve(result)); await settle();
  assert.ok(!document.body.textContent.includes("3.13 €/")); assert.equal(s.released(), 1);
  await s.view.unmount();
});
test("unavailable items are not offered for mass selection and partial coverage is explicit", async () => {
  const s = await setup(async () => ({ ...result, partial: true, items: [item, { ...item, ean: "x", available: false }] }));
  await fire(button("Chercher dans ce magasin"), "click"); await settle();
  assert.match(document.body.textContent, /n’est pas exhaustive/);
  await fire(button("Épingler les 1 résultats affichés"), "click"); assert.equal(s.choices[0].length, 1);
  await s.view.unmount();
});

test("the UI distinguishes an identified drive from a delivery preparation label", async () => {
  const verified = { name: "Magasin A", channel: "drive", verified: true, store_key: "a", store_url: "https://retail.example/stores/a" };
  let s = await setup(async () => ({ ...result, context: verified }));
  await fire(button("Chercher dans ce magasin"), "click"); await settle();
  assert.match(document.body.textContent, /Magasin A · Drive · Magasin identifié/);
  assert.equal(document.querySelector('a[href="https://retail.example/stores/a"]')?.textContent, "Voir le magasin sur le site ↗");
  await s.view.unmount();
  s = await setup(async () => ({ ...result, context: { name: "Préparateur B", channel: "delivery", verified: false, identification: "preparation_label" } }));
  await fire(button("Chercher dans ce magasin"), "click"); await settle();
  assert.match(document.body.textContent, /Préparateur B · Livraison/);
  assert.match(document.body.textContent, /sans fournir son identifiant unique/);
  assert.ok(!document.body.textContent.includes("Magasin identifié")); await s.view.unmount();
});
