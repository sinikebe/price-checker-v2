import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule } from "./fixtures/react-harness.mjs";

const storage = await loadModule("v2-basket-storage.ts");
const shared = await loadModule("v2-shared-basket.ts");
const share = await loadModule("v2-basket-share.ts", { "./v2-basket-storage": storage });
const view = await loadModule("v2-basket-view.ts");

test("an EAN-only selection survives storage, a share link and shared-basket conversion without losing codes", () => {
  const item = { kind: "selection", name: "Mayonnaises", include: [], barcodes: ["3017620422003", "8720182791719"], quantity: { amount: "1", unit: "kg" } };
  assert.equal(storage.validSelection(item), true);
  const stored = new Map();
  globalThis.localStorage = { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) };
  stored.set('v2:basket:anonymous', JSON.stringify([item]));
  assert.deepEqual(storage.readV2Basket(null), [item]);
  assert.deepEqual(share.sharedEntryItem(share.decodeBasketShare(share.encodeBasketShare([item]))[0]).barcodes, item.barcodes);
  const ref = shared.lineRef(item);
  assert.deepEqual(ref.barcodes, item.barcodes);
  const result = shared.sharedItems([{ id: 1, kind: 'selection', label: item.name, spec: ref, quantity: item.quantity }]);
  assert.equal(result.unavailable.length, 0);
  assert.deepEqual(result.items[0].barcodes, item.barcodes);
  assert.match(view.selectionSummary(item), /2 références/);
  assert.match(view.itemHref(item), /^\/v2\/produits\?/);
  assert.equal(storage.validSelection({ ...item, barcodes: [] }), false);
  assert.equal(storage.validSelection({ ...item, barcodes: ['invalid'] }), false);
});
