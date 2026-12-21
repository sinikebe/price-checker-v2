import assert from "node:assert/strict";
import { test } from "node:test";
import { act, fire, h, loadModule, render, settle, startDom } from "./fixtures/react-harness.mjs";

const api = await loadModule("v2-off-search.ts", { "./v2-off-browser": await loadModule("v2-off-browser.ts") });
const brand = (id, name = id) => ({ id, name, keys: [`xx:${id}`] });
const category = (id, name) => ({ id, name, keys: [id] });
const page = (names = [brand("amora", "Amora"), brand("heinz", "Heinz")], changes = {}) => ({
  products: [{ code: "3017620422003", name: "Mayonnaise", genericName: "", brand: "Amora", brandKeys: ["xx:amora"], quantity: "235 g", image: null }],
  brands: names, moreBrands: false, categories: [category("en:mayonnaises", "Mayonnaises"), category("en:sandwiches", "Sandwichs")],
  moreCategories: true, total: 25, exact: true, page: 1, pages: 2, ...changes,
});

async function setup(search, collect = async () => ({ products: [], skipped: 0 })) {
  startDom();
  const calls = [];
  const { default: Component } = await loadModule("V2OffSearch.tsx", {
    "./V2Info": { default: () => null },
    "react-router-dom": { Link: ({ to, children, ...props }) => h("a", { href: to, ...props }, children), useNavigate: () => () => {} },
    "./useAppMode": { useAppMode: () => ({ mode: "shopping", canSwitch: false }) },
    "./v2-barcode": { barcodeProduct: () => { throw new Error("A search must not create a product"); } },
    "./v2-off-browser": { OFF_PRODUCT_PAGE: "https://world.openfoodfacts.org/product/" },
    "./V2OffResultList": { default: ({ products }) => h("ul", null, products.map(p => h("li", { key: p.code }, p.name))) },
    "./v2-off-search": { ...api, collectOffSelection: collect, searchOffCatalogue: async (request, signal) => { calls.push(request); return search(request, signal); } },
    "./v2-http": { errorText: reason => reason.message },
    "./v2-search-selection": { fromOff: item => item },
  });
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "/api/v2/products/by-barcodes");
    assert.deepEqual(Object.keys(JSON.parse(options.body)), ["codes"]);
    return { ok: true, json: async () => ({ matches: {} }) };
  };
  return { Component, calls };
}
const button = name => [...document.querySelectorAll("button")].find(node => node.textContent === name);
const checks = () => [...document.querySelectorAll('.v2-off-brands .v2-off-brand-options input')];
const categoryChecks = () => [...document.querySelectorAll('.v2-off-category-options input')];
const inField = (field, name) => [...document.querySelectorAll(field + ' button')].find(node => node.textContent === name);
async function selectCategories(names) {
  await fire(inField('.v2-off-categories', 'Tout décocher'), 'click');
  for (const name of names) {
    const input = categoryChecks().find(input => input.parentElement.textContent === name);
    input.checked = true; await fire(input, 'click');
  }
  await fire(button('Appliquer les catégories'), 'click'); await settle();
}

test("typing does not search OFF; submitting populates only matching brands, all checked", async () => {
  const { Component, calls } = await setup(async () => page());
  const view = await render(h(Component, { query: "mayonnaise" }));
  assert.equal(calls.length, 0);
  await view.update(h(Component, { query: "mayonnaise", submitted: "mayonnaise" })); await settle();
  assert.equal(calls.length, 1);
  assert.deepEqual(checks().map(input => input.parentElement.textContent), ["Amora", "Heinz"]);
  assert.ok(checks().every(input => input.checked));
  assert.ok(!document.body.textContent.includes("hors de France"));
  await view.unmount();
});

test("multiple categories are OR-ed; brands and all pagination keep the applied categories", async () => {
  const { Component, calls } = await setup(async request => page(request.categories ? [brand("amora", "Amora")] : undefined,
    { page: request.page || 1, moreBrands: true }));
  const view = await render(h(Component, { query: "mayonnaise", submitted: "mayonnaise" })); await settle();
  try {
    assert.ok(categoryChecks().every(input => input.checked));
    await selectCategories(["Mayonnaises", "Sandwichs"]);
    assert.deepEqual(calls.at(-1).categories.selected, ["en:mayonnaises", "en:sandwiches"]);
    assert.equal(calls.at(-1).categories.other, false);
    assert.equal(calls.at(-1).brands, undefined);
    assert.deepEqual(checks().map(input => input.parentElement.textContent), ["Amora"]);
    const other = document.querySelector(".v2-off-brand-other input"); other.checked = false; await fire(other, "click");
    await fire(button("Appliquer les marques"), "click"); await settle();
    assert.deepEqual(calls.at(-1).brands.selected, ["xx:amora"]);
    await fire(button("Suivant →"), "click"); await settle();
    assert.equal(calls.at(-1).page, 2);
    assert.deepEqual(calls.at(-1).categories.selected, ["en:mayonnaises", "en:sandwiches"]);
    await fire(button("Afficher d’autres marques"), "click"); await settle();
    assert.deepEqual(calls.at(-1).categories.selected, ["en:mayonnaises", "en:sandwiches"]);
  } finally { await view.unmount(); }
});

test("no category selected matches nothing; a failed change preserves old results and blocks bulk selection", async () => {
  const { Component } = await setup(async request => {
    if (request.categories?.selected.includes("en:sandwiches")) throw new Error("Recherche indisponible");
    return request.categories ? page([], { products: [], total: 0, pages: 1, categories: [], moreCategories: false }) : page();
  });
  const view = await render(h(Component, { query: "mayonnaise", submitted: "mayonnaise" })); await settle();
  try {
    await selectCategories([]);
    assert.match(document.body.textContent, /Aucune catégorie cochée/);
    assert.equal(categoryChecks().length, 2);
    await selectCategories(["Sandwichs"]);
    assert.match(document.querySelector('[role="alert"]').textContent, /Recherche indisponible/);
    assert.equal(button("Suivant →"), undefined);
    await view.update(h(Component, { query: "skyr", submitted: "skyr" })); await settle();
    assert.ok(categoryChecks().every(input => input.checked));
  } finally { await view.unmount(); }
});

test("unchecking everything leaves the choices available and a new identification resets them", async () => {
  const { Component, calls } = await setup(async request => request.brands && !request.brands.other && !request.brands.selected.length
    ? page([], { products: [], total: 0, pages: 1 }) : request.query === "skyr" ? page([brand("danone", "Danone")]) : page());
  const view = await render(h(Component, { query: "mayonnaise", submitted: "mayonnaise" })); await settle();
  await fire(inField(".v2-off-brands", "Tout décocher"), "click");
  assert.equal(calls.length, 1, "checkboxes do not fire requests individually");
  assert.ok(checks().every(input => !input.checked));
  await fire(button("Appliquer les marques"), "click"); await settle();
  assert.ok(document.body.textContent.includes("Aucune marque cochée"));
  assert.equal(checks().length, 2);
  await view.update(h(Component, { query: "skyr", submitted: "mayonnaise" })); await settle();
  assert.equal(calls.length, 2);
  assert.equal(checks().length, 0);
  await view.update(h(Component, { query: "skyr", submitted: "skyr" })); await settle();
  assert.equal(checks()[0].parentElement.textContent, "Danone");
  assert.equal(checks()[0].checked, true);
  await view.unmount();
});

test("a brand choice filters server-side across pages and remains visible when unchecked", async () => {
  const { Component, calls } = await setup(async request => page(undefined, { page: request.page || 1 }));
  const view = await render(h(Component, { query: "mayonnaise", submitted: "mayonnaise" })); await settle();
  const heinz = checks()[1];
  heinz.checked = false; await fire(heinz, "click");
  await fire(button("Appliquer les marques"), "click"); await settle();
  assert.deepEqual(calls.at(-1).brands.selected, ["xx:amora"]);
  assert.deepEqual(calls.at(-1).brands.known, ["xx:amora", "xx:heinz"]);
  assert.equal(checks()[1].checked, false);
  await fire(button("Suivant →"), "click"); await settle();
  assert.equal(calls.at(-1).page, 2);
  assert.deepEqual(calls.at(-1).brands.selected, ["xx:amora"]);
  assert.equal(checks()[1].checked, false);
  await view.unmount();
});

test("late results from a previous identification cannot replace the current brands", async () => {
  let resolveFirst;
  const { Component } = await setup(request => request.query === "mayonnaise" ? new Promise(resolve => { resolveFirst = resolve; }) : Promise.resolve(page([brand("danone", "Danone")])));
  const view = await render(h(Component, { query: "mayonnaise", submitted: "mayonnaise" }));
  await view.update(h(Component, { query: "skyr", submitted: "skyr" })); await settle();
  await act(async () => { resolveFirst(page()); }); await settle();
  assert.deepEqual(checks().map(input => input.parentElement.textContent), ["Danone"]);
  await view.unmount();
});

test("additional facets are requested explicitly, start checked, and survive pagination", async () => {
  const { Component, calls } = await setup(async request => request.discoverAfter ? page([brand("benedicta", "Bénédicta")], { total: 4, pages: 1 })
    : page(undefined, { moreBrands: true, page: request.page || 1 }));
  const view = await render(h(Component, { query: "mayonnaise", submitted: "mayonnaise" })); await settle();
  await fire(button("Afficher d’autres marques"), "click"); await settle();
  assert.deepEqual(calls.at(-1).discoverAfter, ["xx:amora", "xx:heinz"]);
  assert.equal(checks().length, 3); assert.ok(checks().every(input => input.checked));
  await fire(button("Suivant →"), "click"); await settle();
  assert.equal(checks().length, 3); assert.ok(checks().every(input => input.checked));
  await view.unmount();
});

test("discovering brand variants after filtering requires applying before the next page", async () => {
  const { Component, calls } = await setup(async request => request.discoverAfter ? page([{ ...brand("amora", "Amora"), keys: ["xx:AMORA"] }])
    : page(undefined, { moreBrands: true }));
  const view = await render(h(Component, { query: "mayonnaise", submitted: "mayonnaise" })); await settle();
  const heinz = checks()[1];
  heinz.checked = false; await fire(heinz, "click");
  await fire(button("Appliquer les marques"), "click"); await settle();
  await fire(button("Afficher d’autres marques"), "click"); await settle();
  assert.equal(button("Suivant →").disabled, true);
  assert.equal(checks()[1].checked, false);
  await fire(button("Appliquer les marques"), "click"); await settle();
  assert.deepEqual(calls.at(-1).brands.selected, ["xx:amora", "xx:AMORA"]);
  assert.equal(button("Suivant →").disabled, false);
  await view.unmount();
});

test("select all uses applied category and brand filters, independently of the visible page", async () => {
  const pinned = [], collections = []; let finished = 0;
  const selection = { locked: false, items: [], selected: () => false,
    beginCollection: () => () => { finished++; }, choose: (items, checked) => { assert.equal(checked, true); pinned.push(...items); } };
  const all = Array.from({ length: 25 }, (_, i) => ({ code: String(3000000000000 + i) }));
  const { Component } = await setup(async request => page(undefined, { page: request.page || 1 }), async request => {
    collections.push(request); return { products: all, skipped: 0 };
  });
  const view = await render(h(Component, { query: "mayonnaise", submitted: "mayonnaise", selection })); await settle();
  try {
    await selectCategories(["Mayonnaises", "Sandwichs"]);
    const heinz = checks()[1]; heinz.checked = false; await fire(heinz, 'click');
    assert.equal(button('Sélectionner tous les résultats filtrés (25)').disabled, true);
    await fire(button('Appliquer les marques'), 'click'); await settle();
    await fire(button('Suivant →'), 'click'); await settle();
    await fire(button('Sélectionner tous les résultats filtrés (25)'), 'click'); await settle();
    assert.equal(pinned.length, 25);
    assert.equal(collections[0].page, undefined);
    assert.deepEqual(collections[0].categories.selected, ['en:mayonnaises', 'en:sandwiches']);
    assert.deepEqual(collections[0].brands.selected, ['xx:amora']);
    assert.equal(finished, 1);
  } finally { await view.unmount(); }
});

test("cancelling bulk loading or changing identification never commits stale or partial pins", async () => {
  const pending = [], pinned = []; let finished = 0;
  const selection = { locked: false, items: [], selected: () => false, beginCollection: () => () => { finished++; }, choose: items => pinned.push(...items) };
  const { Component } = await setup(async () => page(), (_request, signal) => new Promise(resolve => pending.push({ resolve, signal })));
  const screen = query => h(Component, { query, submitted: query, selection });
  const view = await render(screen('mayonnaise')); await settle();
  try {
    await fire(button('Sélectionner tous les résultats filtrés (25)'), 'click');
    await fire(button('Annuler la sélection'), 'click');
    assert.equal(pending[0].signal.aborted, true);
    await act(async () => pending[0].resolve({ products: [{ code: '3017620422003' }], skipped: 0 })); await settle();
    assert.equal(pinned.length, 0);
    assert.match(document.body.textContent, /Sélection annulée/);
    await fire(button('Sélectionner tous les résultats filtrés (25)'), 'click');
    await view.update(screen('skyr')); await settle();
    assert.equal(pending[1].signal.aborted, true);
    await act(async () => pending[1].resolve({ products: [{ code: '3017620422003' }], skipped: 0 })); await settle();
    assert.equal(pinned.length, 0);
    assert.equal(finished, 2);
  } finally { await view.unmount(); }
});
