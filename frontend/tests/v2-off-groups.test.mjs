import assert from "node:assert/strict";
import { test } from "node:test";
import { fire, h, loadModule, render, startDom } from "./fixtures/react-harness.mjs";

const grouping = await loadModule("v2-off-groups.ts");
const { groupOffResults, offFormat } = grouping;
const nutrition = { "energy-kcal_100g": 600, fat_100g: 60, "saturated-fat_100g": 4, carbohydrates_100g: 2, sugars_100g: 1, proteins_100g: 1, salt_100g: 1 };
const product = (code, quantity, changes = {}) => ({
  code, quantity, name: `Amora Mayonnaise 5 ingrédients ${quantity}`, genericName: "Mayonnaise.",
  brand: "Amora", brandKeys: ["xx:Amora"], image: null,
  comparison: { productName: `Amora Mayonnaise 5 ingrédients ${quantity}`, ingredients: "Huile 75%, moutarde, jaune d’œuf, vinaigre, sel.",
    nutrition, labels: ["en:no-preservatives"], allergens: ["en:eggs", "en:mustard"], traces: null }, ...changes,
});
const edit = (p, comparison) => ({ ...p, comparison: { ...p.comparison, ...comparison } });
const a = product("3000000000001", "500 g"), b = product("3000000000002", "1 kg");

test("verified package variants share a display card, with every EAN and original quantity preserved", () => {
  const input = [b, a], before = JSON.stringify(input);
  const groups = groupOffResults(input);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].formats, ["500 g", "1 kg"]);
  assert.deepEqual(groups[0].products.map(p => p.code), [a.code, b.code]);
  assert.equal(groups[0].name, "Amora Mayonnaise 5 ingrédients");
  assert.equal(JSON.stringify(input), before);
});

test("package arithmetic preserves multipacks, and never converts volume to mass", () => {
  assert.equal(offFormat("0,5 kg ℮").key, offFormat("500g").key);
  assert.equal(offFormat("4 × 125 g").total, 500);
  assert.notEqual(offFormat("4 × 125 g").key, offFormat("500 g").key);
  for (const ambiguous of ["", "6 pièces", "400 g / 250 g égoutté", "4,7 kg / 5 L", "environ 500 g", "0 g", "-500g"])
    assert.equal(offFormat(ambiguous), null);
  assert.equal(groupOffResults([a, product(b.code, "500 ml")]).length, 2);
  assert.deepEqual(groupOffResults([a, product(b.code, "4 x 125 g")])[0].formats, ["500 g", "4 x 125 g"]);
});

test("only a confirmed trailing quantity is stripped; conflicting names and numerical recipe claims stay separate", () => {
  const conflict = product(b.code, "500 g", { name: "Mayonnaise 250 g" });
  conflict.comparison.productName = conflict.name;
  const conflicted = groupOffResults([a, conflict]);
  assert.equal(conflicted.length, 2);
  assert.match(conflicted[1].reason, /contredit/);
  for (const name of ["Amora Mayonnaise 3 ingrédients 1 kg", "Amora Mayonnaise 0% 1 kg", "Amora Mayonnaise Bio 1 kg", "Amora Mayonnaise citron 1 kg"])
    assert.equal(groupOffResults([a, edit({ ...b, name }, { productName: name })]).length, 2);
});

test("ingredients, their order and percentages, and even small nutritional differences block a merge", () => {
  for (const comparison of [
    { ingredients: "Huile 74%, moutarde, jaune d’œuf, vinaigre, sel." },
    { ingredients: "Huile 75%, jaune d’œuf, moutarde, vinaigre, sel." },
    { nutrition: { ...nutrition, salt_100g: 1.01 } },
  ]) assert.equal(groupOffResults([a, edit(b, comparison)]).length, 2);
  assert.match(groupOffResults([a, edit(b, { ingredients: "Autre recette" })])[0].reason, /Textes d’ingrédients différents/);
});

test("missing composition or nutrition is not evidence of equality and cannot bridge contradictory products", () => {
  for (const comparison of [{ ingredients: "" }, { nutrition: {} }, { productName: "" }, { nutrition: { ...nutrition, salt_100g: undefined } }])
    assert.equal(groupOffResults([a, edit(b, comparison)]).length, 2);
  const unknown = edit(product("3000000000003", "250 g"), { ingredients: "" });
  assert.equal(groupOffResults([a, unknown, edit(b, { ingredients: "Autre recette" })]).length, 3);
  assert.equal(groupOffResults([a, { ...b, comparison: undefined }]).length, 2);
});

test("same brand set and denomination, labels, allergens and traces are required; missing is not an empty set", () => {
  for (const comparison of [{ labels: ["en:organic"] }, { labels: null }, { allergens: ["en:eggs"] }, { traces: [] }])
    assert.equal(groupOffResults([a, edit(b, comparison)]).length, 2);
  for (const changes of [{ genericName: "Sauce allégée" }, { brandKeys: [] }, { brandKeys: ["xx:Amora", "xx:Unilever"] }])
    assert.equal(groupOffResults([a, { ...b, ...changes }]).length, 2);
  assert.equal(groupOffResults([a, edit({ ...b, brandKeys: ["xx:AMORA", "xx:amora"] }, { allergens: ["en:mustard", "en:eggs"] })]).length, 1);
});

test("identical amounts with different EANs remain accessible inside one format", () => {
  const groups = groupOffResults([a, product(b.code, "0,5 kg")]);
  assert.equal(groups.length, 1); assert.equal(groups[0].formats.length, 1); assert.equal(groups[0].products.length, 2);
});

test("display-only grouping keeps reference-specific actions and can be turned off without a request", async () => {
  startDom();
  const opened = [];
  const { default: List } = await loadModule("V2OffResultList.tsx", {
    "react-router-dom": { Link: ({ to, children, ...props }) => h("a", { href: to, ...props }, children) },
    "./V2Info": { default: ({ children }) => h("span", null, children) },
    "./v2-off-browser": { OFF_PRODUCT_PAGE: "https://world.openfoodfacts.org/product/" },
    "./v2-off-groups": grouping,
    "./v2-search-selection": { fromOff: (item, productId) => ({ ...item, productId }), sameCandidate: (a, b) => a.code === b.code },
    "./v2-basket-storage": { SELECTION_MAX_MEMBERS: 20 },
  });
  const original = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("Grouping must not request or write anything"); };
  const view = await render(h(List, { products: [a, b], ours: { [a.code]: 12 }, busy: null,
    signedIn: true, contributing: false, onOpen: code => opened.push(code) }));
  try {
    assert.match(document.body.textContent, /2 références · 1 carte sur cette page/);
    assert.match(document.querySelector("summary").textContent, /2 formats · 2 références/);
    assert.equal(document.querySelector('a[href="/v2/produits/12"]').textContent, "Voir la fiche");
    assert.ok(document.querySelector(`a[href="https://world.openfoodfacts.org/product/${b.code}"]`));
    await fire([...document.querySelectorAll("button")].find(el => el.textContent === "Ouvrir ici"), "click");
    assert.deepEqual(opened, [b.code]);
    const checkbox = document.querySelector('input[type="checkbox"]');
    checkbox.checked = false; await fire(checkbox, "click");
    assert.equal(document.querySelectorAll("summary").length, 0);
    assert.match(document.body.textContent, /2 références · 2 cartes sur cette page/);
    assert.equal(document.querySelectorAll(".v2-off-result-row").length, 2);
  } finally { globalThis.fetch = original; await view.unmount(); }
});
