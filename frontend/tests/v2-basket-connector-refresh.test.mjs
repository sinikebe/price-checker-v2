import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/v2/v2-connector-refresh.ts", import.meta.url), "utf8");
const { basketBatches, enabledConnectors, forgetEnabledConnectors } = await import("data:text/javascript;base64," +
  Buffer.from(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText).toString("base64"));

test("a store selection and a concrete enabled product are required", () => {
  const product = { id: 7 };
  assert.deepEqual(basketBatches([product], [], [], []), []);
  assert.deepEqual(basketBatches([], [42], [], []), []);
  const items = [product, { kind: "group" }, { kind: "text" }, { kind: "selection" }, { kind: "scope" },
    { id: 8, disabled: true }, { id: 9 }, product];
  assert.deepEqual(basketBatches(items, [42, 42, -1], [], []), [{ product_ids: [7, 9], store_ids: [42] }]);
});

test("shared basket contributions are kept separate from personal lines and other members", () => {
  const mine = { kind: "product", mine: true, product: { id: 6 } };
  const shared = [mine, { ...mine, mine: false, product: { id: 4 } }, { ...mine, product: null },
    { ...mine, disabled: true, product: { id: 3 } }, { ...mine, kind: "group", product: { id: 8 } }];
  assert.deepEqual(basketBatches([{ id: 1 }], [2], shared, [5]), [
    { product_ids: [1], store_ids: [2] }, { product_ids: [6], store_ids: [5] },
  ]);
  assert.deepEqual(basketBatches([], [2], shared, []), []);
});

test("the legacy queue only displays active server connectors and never enqueues products", async () => {
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "/api/v2/connector-stores/versions");
    assert.equal(init.method, undefined);
    calls++;
    return Response.json({ connectors: [{ id: "ext", type: "extension", enabled: true },
      { id: "legacy", enabled: true }, { id: "off", enabled: false }] });
  };
  assert.deepEqual((await enabledConnectors()).map(c => c.id), ["legacy"]);
  await enabledConnectors();
  assert.equal(calls, 1);
  forgetEnabledConnectors();
  await enabledConnectors();
  assert.equal(calls, 2);
});
