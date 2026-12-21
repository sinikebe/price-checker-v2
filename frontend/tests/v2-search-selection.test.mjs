import assert from "node:assert/strict";
import { test } from "node:test";
import { act, fire, h, loadModule, render, settle, startDom } from "./fixtures/react-harness.mjs";

const storage = await loadModule("v2-basket-storage.ts");
const logic = await loadModule("v2-search-selection.ts", { "./v2-basket-storage": storage });
const { searchSelectionReducer: reduce, emptySearchSelection: empty, fromOff, unusedSelectionName } = logic;
const candidate = (code, changes = {}) => ({ code, name: "Mayonnaise", brand: "Amora", quantity: "235 g", image: null, ...changes });
const choose = (items, checked = true, suggestedName = "Mayonnaise") => ({ type: "choose", items, checked, suggestedName });
const a = candidate("8720182791719"), b = candidate("8710522920725", { quantity: "400 g" });

test("pins keep their order and first group name across searches; EAN, GTIN and local references are deduplicated", () => {
  let state = reduce(empty(), choose([a]));
  state = reduce(state, choose([b], true, "Sauce"));
  state = reduce(state, choose([candidate("08720182791719", { productId: 12 })]));
  state = reduce(state, choose([candidate("", { productId: 12, name: "Fiche locale" })]));
  assert.equal(state.name, "Mayonnaise");
  assert.deepEqual(state.items.map(p => p.code), [a.code, b.code]);
  assert.equal(state.items[0].productId, 12);
  state = reduce(state, choose([candidate("08720182791719")], false));
  assert.deepEqual(state.items.map(p => p.code), [b.code]);
  state = reduce(state, { type: "reset" });
  assert.deepEqual(state, { ...empty(), generation: 1 });
});

test("a batch exceeding the basket limit is refused in full without dropping the existing selection", () => {
  const items = Array.from({ length: 9999 }, (_, i) => candidate(String(1000000000000 + i)));
  const state = reduce(empty(), choose(items));
  const rejected = reduce(state, choose([a, b]));
  assert.equal(rejected.items.length, 9999);
  assert.match(rejected.error, /10.*000 références/);
  const filled = reduce(rejected, choose([a]));
  assert.equal(filled.items.length, 10000);
  assert.equal(filled.error, "");
  assert.equal(reduce(filled, choose([a], false)).items.length, 9999);
});

test("OFF candidates retain display facts only in memory and names cannot collide with an existing basket selection", () => {
  const item = fromOff({ ...a, comparison: { ingredients: "private fixture" }, brandKeys: ["xx:amora"] }, 12);
  assert.equal(item.comparison, undefined);
  assert.equal(item.brandKeys, undefined);
  assert.equal(unusedSelectionName("Mayonnaise", [{ kind: "selection", name: "MAYONNAISE", include: [{ product: 1 }] }]), "Mayonnaise (2)");
  const long = "a".repeat(100);
  const name = unusedSelectionName(long, [{ kind: "selection", name: long }]);
  assert.equal(name.length, 100); assert.ok(name.endsWith(" (2)"));
});

async function setup(resolve = async () => ({ id: 12 }), existing = []) {
  startDom();
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
  const added = [];
  let controls;
  const context = await loadModule("V2SearchSelectionContext.tsx", {
    "./V2BasketContext": { useV2Basket: () => ({ items: existing, add: item => added.push(item) }) },
    "./v2-barcode": { barcodeProduct: resolve },
    "./v2-search-selection": logic,
  });
  const panel = await loadModule("V2SearchSelection.tsx", {
    "react-router-dom": { Link: ({ to, children, ...props }) => h("a", { href: to, ...props }, children) },
    "./V2SearchSelectionContext": context,
    "./v2-search-selection": logic,
    "./v2-basket-storage": storage,
    "./useOnline": { useOnline: () => true },
  });
  function Screen({ signedIn = true }) {
    controls = context.useSearchSelection();
    return h(panel.default, { signedIn, onRestart: controls.reset });
  }
  const screen = (key = "first", signedIn = true) => h(context.V2SearchSelectionProvider, null, h(Screen, { key, signedIn }));
  const view = await render(screen());
  return { view, screen, added, controls: () => controls, context };
}
const button = name => [...document.querySelectorAll("button")].find(el => el.textContent === name);

test("pinned panel survives search-page remounts, publishes one basket selection and only resets on an explicit restart", async () => {
  const { view, screen, controls, added } = await setup();
  try {
    await act(async () => controls().choose([{ ...a, productId: 12 }], true, "Mayonnaise"));
    await view.update(screen("other-search"));
    assert.equal(document.querySelectorAll(".v2-search-pins li").length, 1);
    await act(async () => controls().choose([{ ...b, productId: 13 }], true, "Autre recherche"));
    await fire(button("Ajouter au panier"), "click"); await settle();
    assert.deepEqual(added, [{ kind: "selection", name: "Mayonnaise", include: [], barcodes: [a.code, b.code] }]);
    assert.equal(storage.validSelection(added[0]), true);
    assert.equal(button("Ajouté au panier").disabled, true);
    await act(async () => controls().addToBasket(true));
    assert.equal(added.length, 1);
    await fire(button("Recommencer la recherche"), "click");
    assert.equal(document.querySelectorAll(".v2-search-pins li").length, 0);
    assert.equal(controls().name, "");
    assert.equal(added.length, 1, "Restart never empties the basket");
  } finally { await view.unmount(); }
});

test("large selections are one basket line of identifiers, without product-creation requests or OFF data", async () => {
  const { view, screen, controls, added } = await setup(() => assert.fail("No product-creation request"));
  try {
    await view.update(screen("anonymous", false));
    const items = Array.from({ length: 205 }, (_, i) => candidate(String(1000000000000 + i)));
    await act(async () => controls().choose(items, true, "Toutes les mayonnaises"));
    assert.equal(button("Ajouter au panier").disabled, false);
    assert.equal(document.querySelectorAll('.v2-search-pins li').length, 20, "Large pin lists render progressively");
    await fire(button("Ajouter au panier"), "click"); await settle();
    assert.equal(added.length, 1);
    assert.deepEqual(added[0].include, []);
    assert.deepEqual(added[0].barcodes, items.map(item => item.code));
    assert.equal(storage.validSelection(added[0]), true);
    assert.ok(!JSON.stringify(added[0]).includes('235 g'));
    assert.match(document.body.textContent, /205 références dans une seule ligne/);
  } finally { await view.unmount(); }
});

test("collecting locks basket submission and restart; completion preserves earlier pins", async () => {
  const { view, controls, added } = await setup();
  try {
    await act(async () => controls().choose([a], true, "Mayo"));
    let finish;
    await act(async () => { finish = controls().beginCollection(); });
    assert.equal(button("Recommencer la recherche").disabled, true);
    assert.equal(controls().reset(), false);
    await act(async () => controls().addToBasket(true));
    assert.equal(added.length, 0);
    await act(async () => { controls().choose([b], true, "Mayo"); finish(); });
    assert.equal(button("Ajouter au panier").disabled, false);
    assert.deepEqual(controls().items.map(item => item.code), [a.code, b.code]);
  } finally { await view.unmount(); }
});

test("reference checkboxes reflect pinned state after changing the query, brands, page or grouping display", async () => {
  const { view, controls, context } = await setup();
  const groups = await loadModule("v2-off-groups.ts");
  const { default: Results } = await loadModule("V2OffResultList.tsx", {
    "react-router-dom": { Link: ({ to, children }) => h("a", { href: to }, children) },
    "./V2Info": { default: () => null },
    "./v2-off-browser": { OFF_PRODUCT_PAGE: "https://world.openfoodfacts.org/product/" },
    "./v2-off-groups": groups, "./v2-search-selection": logic, "./v2-basket-storage": storage,
  });
  const product = item => ({ ...item, genericName: "", brandKeys: ["xx:amora"] });
  function ResultsScreen({ products, name }) {
    const selection = context.useSearchSelection();
    return h(Results, { products, selection, suggestedName: name, ours: {}, busy: null, signedIn: false, contributing: false, onOpen: () => {} });
  }
  // Use the existing provider and change only its children, as the real keyed catalogue does.
  const screen = (products, name) => h(context.V2SearchSelectionProvider, null,
    h(ResultsScreen, { key: name, products, name }));
  try {
    await act(async () => controls().choose([a], true, "Mayonnaise"));
    await view.update(screen([product(b)], "Another brand / page"));
    let checkbox = document.querySelector(".v2-off-result-check input");
    assert.equal(checkbox.checked, false);
    checkbox.checked = true; await fire(checkbox, "click");
    await view.update(screen([product(a), product(b)], "New query"));
    assert.ok([...document.querySelectorAll(".v2-off-result-check input")].every(input => input.checked));
    const groupToggle = document.querySelector(".v2-off-group-tools input");
    groupToggle.checked = false; await fire(groupToggle, "click");
    assert.ok([...document.querySelectorAll(".v2-off-result-check input")].every(input => input.checked));
    checkbox = document.querySelector(".v2-off-result-check input");
    checkbox.checked = false; await fire(checkbox, "click");
    assert.deepEqual([...document.querySelectorAll(".v2-off-result-check input")].map(input => input.checked), [false, true]);
  } finally { await view.unmount(); }
});

test("bulk actions pin only the displayed page, preserve other pins and refuse overflow or unapplied filters", async () => {
  const { view, context } = await setup();
  const groups = await loadModule("v2-off-groups.ts");
  const { default: Results } = await loadModule("V2OffResultList.tsx", {
    "react-router-dom": { Link: ({ to, children }) => h("a", { href: to }, children) },
    "./V2Info": { default: () => null },
    "./v2-off-browser": { OFF_PRODUCT_PAGE: "https://world.openfoodfacts.org/product/" },
    "./v2-off-groups": groups, "./v2-search-selection": logic, "./v2-basket-storage": storage,
  });
  let state;
  const products = [a, b].map(item => ({ ...item, genericName: "", brandKeys: ["xx:amora"] }));
  function Screen({ pending }) {
    state = context.useSearchSelection();
    return h(Results, { products, selection: state, selectionPending: pending, suggestedName: "Mayonnaises",
      ours: {}, busy: null, signedIn: false, contributing: false, onOpen: () => {} });
  }
  const screen = (pending = false) => h(context.V2SearchSelectionProvider, null, h(Screen, { pending }));
  try {
    await view.update(screen());
    const elsewhere = candidate("3250546606267");
    await act(async () => state.choose([elsewhere], true, "Mayo"));
    await fire(button("Épingler toute la page (+2)"), "click");
    assert.deepEqual(state.items.map(p => p.code), [elsewhere.code, a.code, b.code]);
    assert.equal(button("Épingler toute la page").disabled, true);
    assert.match(document.body.textContent, /2 \/ 2 références épinglées/);
    await fire(button("Retirer cette page"), "click");
    assert.deepEqual(state.items.map(p => p.code), [elsewhere.code]);
    await view.update(screen(true));
    assert.equal(button("Épingler toute la page (+2)").disabled, true);
    assert.ok([...document.querySelectorAll(".v2-off-result-check input")].every(input => input.disabled));
    await view.update(screen());
    await act(async () => state.choose(Array.from({ length: 9998 }, (_, i) => candidate(String(1000000000000 + i))), true));
    assert.equal(state.items.length, 9999);
    assert.equal(button("Épingler toute la page (+2)").disabled, true);
    assert.match(document.body.textContent, /il reste 1 place/);
    assert.equal(state.items.length, 9999, "No arbitrary partial bulk addition");
  } finally { await view.unmount(); }
});
