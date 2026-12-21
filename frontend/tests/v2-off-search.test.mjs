import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule } from "./fixtures/react-harness.mjs";

const browser = await loadModule("v2-off-browser.ts");
const { offSearchQuery, parseOffSearchPage, searchOffCatalogue, collectOffSelection, mergeOffBrands, mergeOffCategories } = await loadModule("v2-off-search.ts", { "./v2-off-browser": browser });
const hit = (code, brands = ["xx:amora"]) => ({ code, brands, product_name: "Mayonnaise", quantity: "235 g" });
const categories = selected => ({ known: selected, selected, other: false });
const answer = (overrides = {}) => ({ hits: [hit("3017620422003")], count: 62, page: 1, page_size: 20, is_count_exact: true,
  facets: { brands: { items: [{ key: "xx:amora", name: "Amora", count: 24 }, { key: "xx:heinz", name: "Heinz", count: 23 }, { key: "--other--", name: "Other", count: 15 }] } }, ...overrides });

test("identification is restricted to France, names/denominations and literal input", () => {
  assert.equal(offSearchQuery({ query: "  skyr   nature  " }), 'countries:"en:france" AND (product_name:"skyr" OR generic_name:"skyr") AND (product_name:"nature" OR generic_name:"nature")');
  assert.equal(offSearchQuery({ query: "3017620422003" }), 'countries:"en:france" AND code:"3017620422003"');
  const q = offSearchQuery({ query: 'mayo" OR countries:usa \\ test' });
  assert.ok(q.startsWith('countries:"en:france" AND'));
  assert.ok(q.includes('product_name:"mayo\\""'));
  assert.ok(q.includes('product_name:"countries:usa"'));
  assert.ok(q.includes('product_name:"\\\\"'));
});

test("brand filters apply to the whole query with OR, keep the residual group and never use unsupported * fields", () => {
  const known = ["xx:amora", "xx:Amora", "xx:heinz"];
  assert.equal(offSearchQuery({ query: "mayo", brands: { known, selected: known, other: true } }), offSearchQuery({ query: "mayo" }));
  const selected = offSearchQuery({ query: "mayo", brands: { known, selected: known.slice(0, 2), other: false } });
  assert.ok(selected.endsWith('AND (brands:("xx:amora" OR "xx:Amora"))'));
  const remaining = offSearchQuery({ query: "mayo", brands: { known, selected: ["xx:amora"], other: true } });
  assert.ok(remaining.includes('OR (NOT brands:("xx:amora" OR "xx:Amora" OR "xx:heinz"))'));
  assert.ok(!remaining.includes("*:*"));
  assert.ok(offSearchQuery({ query: "mayo", discoverAfter: known }).endsWith('AND NOT brands:("xx:amora" OR "xx:Amora" OR "xx:heinz")'));
});

test("facets use all matches, deduplicate case variants, preserve multiple brands and identify incomplete facets", () => {
  const page = parseOffSearchPage(answer({ hits: [hit("3017620422003", ["xx:Amora", "xx:Unilever"]), hit("3017620422003"), { code: "bad" }],
    facets: { brands: { items: [{ key: "xx:amora", name: "Amora", count: 24 }, { key: "xx:heinz", name: "Heinz", count: 23 }, { key: "--other--", count: 15 }, { key: "xx:absent", count: 0 }] } } }));
  assert.equal(page.products.length, 1);
  assert.equal(page.total, 62); assert.equal(page.pages, 4);
  assert.equal(page.moreBrands, true);
  assert.deepEqual(page.brands.map(item => item.id), ["amora", "heinz", "unilever"]);
  assert.deepEqual(page.brands[0].keys, ["xx:amora", "xx:Amora"]);
  assert.equal(page.products[0].brand, "Amora, Unilever");
  assert.equal(mergeOffBrands(page.brands, page.brands).length, 3);
});

test("missing identity values are explicit and a partial or malformed response is not a successful empty search", () => {
  const product = parseOffSearchPage(answer({ hits: [{ code: "3017620422003", generic_name: "Sauce", image_front_small_url: "https://evil.example/x" }] })).products[0];
  assert.equal(product.name, "Sauce"); assert.equal(product.brand, ""); assert.equal(product.image, null);
  assert.throws(() => parseOffSearchPage({}), /terminer/);
  assert.throws(() => parseOffSearchPage(answer({ timed_out: true })), /terminer/);
  assert.equal(parseOffSearchPage(answer({ hits: [], count: 0 })).pages, 1);
});

test("case and accent variants do not produce duplicate brand choices or product labels", () => {
  const page = parseOffSearchPage(answer({ hits: [hit("3017620422003", ["xx:benedicta", "xx:Bénédicta"])],
    facets: { brands: { items: [{ key: "xx:benedicta", name: "Bénédicta", count: 10 },
      { key: "xx:Bénédicta", name: "Bénédicta", count: 5 }] } } }));
  assert.equal(page.brands.length, 1);
  assert.deepEqual(page.brands[0].keys, ["xx:benedicta", "xx:Bénédicta"]);
  assert.equal(page.products[0].brand, "Bénédicta");
  const spaced = parseOffSearchPage(answer({ hits: [hit("3017620422003", ["xx:Thomy - Nestlé", "xx:Thomy Nestlé"])], facets: {} }));
  assert.equal(spaced.brands.length, 1);
  assert.equal(spaced.products[0].brand, "Thomy Nestlé");
});

test("the same search response carries comparison evidence; missing and invalid facts stay unknown", () => {
  const page = parseOffSearchPage(answer({ hits: [{ ...hit("3017620422003"), ingredients_text: "Huile, eau.",
    nutriments: { fat_100g: 70, salt_100g: "1", sugars_100g: -1, energy_100g: Infinity, fat_serving: 7 },
    labels: [], allergens: ["en:eggs"] }] }));
  assert.deepEqual(page.products[0].comparison, { productName: "Mayonnaise", ingredients: "Huile, eau.",
    nutrition: { fat_100g: 70 }, labels: [], allergens: ["en:eggs"], traces: null });
});

test("a cleared selection makes no request; searches paginate, omit credentials and reuse a memory cache", async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => { calls.push({ url: new URL(url), options }); return { ok: true, json: async () => answer() }; };
  try {
    assert.equal((await searchOffCatalogue({ query: "mayo", brands: { known: ["xx:amora"], selected: [], other: false } })).total, 0);
    assert.equal(calls.length, 0);
    const request = { query: "network-test", page: 2 };
    await searchOffCatalogue(request); await searchOffCatalogue(request);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.origin, "https://search.openfoodfacts.org");
    assert.equal(calls[0].url.searchParams.get("page"), "2");
    assert.equal(calls[0].url.searchParams.get("facets"), "brands,categories");
    assert.ok(calls[0].url.searchParams.get("fields").includes("ingredients_text,nutriments,labels,allergens,traces"));
    assert.equal(calls[0].options.credentials, "omit");
    assert.equal(calls[0].options.cache, "no-store");
    const controller = new AbortController();
    const cancelled = searchOffCatalogue({ query: "cancelled-query" }, controller.signal);
    controller.abort(); await assert.rejects(cancelled, { name: "AbortError" });
    assert.equal(calls.length, 1);
  } finally { globalThis.fetch = original; }
});

test("categories use exact taxonomy keys and combine with identification and brands across all results", () => {
  const query = offSearchQuery({ query: "mayonnaise", categories: categories(["en:mayonnaises", "en:Mayonnaises"]),
    brands: { known: ["xx:amora"], selected: ["xx:amora"], other: false } });
  assert.ok(query.startsWith('countries:"en:france" AND (product_name:"mayonnaise" OR generic_name:"mayonnaise")'));
  assert.ok(query.includes('brands:("xx:amora")'));
  assert.ok(query.endsWith('AND (categories:("en:mayonnaises" OR "en:Mayonnaises"))'));
  assert.ok(offSearchQuery({ query: "mayonnaise", categories: categories(['en:test" OR countries:usa']) }).includes('categories:("en:test\\" OR countries:usa")'));
  assert.ok(offSearchQuery({ query: "mayonnaise", categories: categories(["en:mayonnaises"]), discoverAfter: ["xx:amora"] })
    .includes('(categories:("en:mayonnaises")) AND NOT brands:("xx:amora")'));
});

test("category choices come from global facets and observed hits, preserve translations and do not merge different taxonomy ids", () => {
  const result = parseOffSearchPage(answer({ hits: [{ ...hit("3017620422003"), categories: ["en:mayonnaises", "en:Mayonnaises", "fr:mayonnaise-maison"] }],
    facets: { categories: { items: [
      { key: "en:mayonnaises", name: "Mayonnaises", count: 40 },
      { key: "en:light-mayonnaises", name: "Mayonnaises allégées", count: 6 },
      { key: "fr:sauces", name: "Sauces", count: 3 }, { key: "en:sauces", name: "Sauces", count: 3 },
      { key: "en:absent", name: "Absente", count: 0 }, { key: "--other--", count: 8 },
    ] } } }));
  assert.deepEqual(result.products[0].categoryKeys, ["en:mayonnaises", "en:Mayonnaises", "fr:mayonnaise-maison"]);
  const mayo = result.categories.find(category => category.id === "en:mayonnaises");
  assert.equal(mayo.name, "Mayonnaises");
  assert.deepEqual(mayo.keys, ["en:mayonnaises", "en:Mayonnaises"]);
  assert.ok(result.categories.some(category => category.name === "Mayonnaises allégées"), "Not limited to the currently loaded products");
  assert.equal(result.categories.filter(category => category.name === "Sauces").length, 2);
  assert.equal(result.moreCategories, true);
  const merged = mergeOffCategories(result.categories, [{ id: "en:light-mayonnaises", name: "light mayonnaises", keys: ["en:Light-mayonnaises"] }]);
  assert.equal(merged.find(category => category.id === "en:light-mayonnaises").name, "Mayonnaises allégées");
  assert.deepEqual(parseOffSearchPage(answer()).categories, []);
});

test("a category changes the request and its cache key without a separate taxonomy fetch", async () => {
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = async url => { calls.push(new URL(url)); return { ok: true, json: async () => answer() }; };
  try {
    await searchOffCatalogue({ query: "category-cache-test" });
    await searchOffCatalogue({ query: "category-cache-test", categories: categories(["en:mayonnaises"]) });
    await searchOffCatalogue({ query: "category-cache-test", categories: categories(["en:mayonnaises"]) });
    assert.equal(calls.length, 2);
    assert.ok(calls[1].searchParams.get("q").includes('categories:("en:mayonnaises")'));
    assert.ok(calls[1].searchParams.get("fields").split(",").includes("categories"));
  } finally { globalThis.fetch = original; }
});

test("rate limiting stays visible and does not trigger an automatic retry", async () => {
  const original = globalThis.fetch; let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: false, status: 429 }; };
  try { await assert.rejects(searchOffCatalogue({ query: "limited-query" }), /minute/); assert.equal(calls, 1); }
  finally { globalThis.fetch = original; }
});

const barcode = i => {
  const raw = String(300000000000 + i);
  const sum = [...raw].reduce((sum, digit, index) => sum + Number(digit) * (index % 2 ? 3 : 1), 0);
  return raw + (10 - sum % 10) % 10;
};
test("bulk selection reads every filtered page with a stable sort and keeps only valid unique EANs", async () => {
  const calls = [], progress = [], original = globalThis.fetch;
  const products = Array.from({ length: 201 }, (_, i) => hit(barcode(i)));
  products.push(hit('invalid'));
  const request = { query: "mayonnaise", categories: { known: ["en:mayonnaises", "en:sauces"], selected: ["en:mayonnaises"], other: false },
    brands: { known: ["xx:amora"], selected: ["xx:amora"], other: false } };
  globalThis.fetch = async (url, options) => {
    const params = new URL(url).searchParams, page = Number(params.get('page'));
    calls.push(params);
    assert.equal(params.get('q'), offSearchQuery(request));
    assert.equal(params.get('sort_by'), 'code');
    assert.equal(options.credentials, 'omit');
    return { ok: true, json: async () => answer({ hits: products.slice((page - 1) * 200, page * 200), count: products.length, page, page_size: 200 }) };
  };
  try {
    const result = await collectOffSelection(request, new AbortController().signal, value => progress.push(value));
    assert.equal(result.products.length, 201);
    assert.equal(result.products.at(-1).code, barcode(200));
    assert.equal(result.skipped, 1);
    assert.equal(calls.length, 2);
    assert.deepEqual(progress, [{ read: 200, total: 202 }, { read: 202, total: 202 }]);
  } finally { globalThis.fetch = original; }
});

test("bulk loading cannot return a partial snapshot after cancellation, page failure or oversized/inexact results", async () => {
  const original = globalThis.fetch;
  try {
    const controller = new AbortController(); let calls = 0;
    globalThis.fetch = async () => { calls++; return { ok: true, json: async () => answer({ hits: Array.from({length: 200}, (_, i) => hit(barcode(i))), count: 201, page_size: 200 }) }; };
    await assert.rejects(collectOffSelection({ query: 'mayo' }, controller.signal, () => controller.abort()), { name: 'AbortError' });
    assert.equal(calls, 1);
    for (const overrides of [{ count: 10001 }, { is_count_exact: false }, { count: 20, hits: [] }, { timed_out: true }]) {
      globalThis.fetch = async () => ({ ok: true, json: async () => answer({ page_size: 200, ...overrides }) });
      await assert.rejects(collectOffSelection({ query: 'mayo' }, new AbortController().signal, () => {}));
    }
    globalThis.fetch = async () => ({ ok: false, status: 429 });
    await assert.rejects(collectOffSelection({ query: 'mayo' }, new AbortController().signal, () => {}), /minute/);
  } finally { globalThis.fetch = original; }
});

test("category checkboxes combine with OR and no checked category does not make a network request", async () => {
  const known = ['en:light-mayonnaises', 'en:dijon-mayonnaises'];
  const filtered = { query: 'mayo', categories: { known, selected: known, other: false } };
  assert.ok(offSearchQuery(filtered).includes('categories:("en:light-mayonnaises" OR "en:dijon-mayonnaises")'));
  assert.equal(offSearchQuery({ ...filtered, categories: { known, selected: known, other: true } }), offSearchQuery({ query: 'mayo' }));
  const original = globalThis.fetch;
  globalThis.fetch = () => assert.fail('No category: no network request');
  try {
    const request = { ...filtered, categories: { known, selected: [], other: false } };
    assert.equal((await searchOffCatalogue(request)).total, 0);
    assert.deepEqual(await collectOffSelection(request, new AbortController().signal, () => {}), { products: [], skipped: 0 });
  } finally { globalThis.fetch = original; }
});
