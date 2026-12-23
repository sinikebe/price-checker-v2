import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";

const compile = name => ts.transpileModule(readFileSync(new URL("../src/v2/" + name + ".ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const moduleURL = code => "data:text/javascript;base64," + Buffer.from(code).toString("base64");
const manifestURL = moduleURL(compile("v2-extension-manifest"));
const filesURL = moduleURL(compile("v2-extension-files").replace("./v2-extension-manifest", manifestURL));
const { extensionBundle } = await import(filesURL);
const { validInstance, instanceManifest } = await import(manifestURL);
const { makeZip, crc32 } = await import(moduleURL(compile("v2-zip")));
const bridge = await import(moduleURL(compile("v2-extension-bridge").replace("./v2-extension-files", filesURL)));
const origin = "https://price.example";
const connector = { connector_id: "demo", revision: "a".repeat(40), version: "1.2.3" };
const plan = { name: "Demo", adapter: "shop", store_id: 45, store_key: "shop-1",
  items: [{ product_id: 4, ean: "3560070328888", lease: "keep-this-on-the-page" }] };
const reading = { product_id: 4, ean: "3560070328888", outcome: "price", price: 2.95, available: true, currency: "EUR", store_key: "shop-1" };

test("the ZIP contains only the pinned connector files and the instance configuration", async () => {
  const base = { host_permissions: ["https://retail.example/*"], content_scripts: [], manifest_version: 3 };
  const pkg = { ...connector, id: "demo", files: { "manifest.json": JSON.stringify(base), "bridge.js": "// bridge" }, bridge: ["bridge.js"] };
  globalThis.fetch = async url => { assert.equal(url, "/api/v2/connector-stores/demo/extension"); return Response.json(pkg); };
  const bundle = await extensionBundle(pkg, origin);
  const manifest = JSON.parse(bundle.find(file => file.name === "manifest.json").text);
  assert.deepEqual(manifest.host_permissions, ["https://retail.example/*", origin + "/*"]);
  assert.deepEqual(manifest.content_scripts[0].js, ["instance.js", "bridge.js"]);
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const zip = makeZip(bundle.map(file => ({ name: file.name, data: new TextEncoder().encode(file.text) })));
  const check = spawnSync("python3", ["-I", "-c", "import io,sys,zipfile;z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));assert z.testzip() is None;print(sorted(z.namelist()));print(z.read('instance.js').decode())"], { input: zip });
  assert.equal(check.status, 0, String(check.stderr));
  assert.match(String(check.stdout), /'bridge.js', 'instance.js', 'manifest.json'/);
  // Packages read either the list of allowed sites or, for the older ones, a single one.
  const instance = vm.createContext({});
  vm.runInContext(bundle.find(file => file.name === "instance.js").text, instance);
  assert.deepEqual(JSON.parse(JSON.stringify(instance.PriceCheckerInstance)), { origin, origins: [origin], id: "demo", revision: pkg.revision });
  await assert.rejects(extensionBundle({ ...pkg, revision: "b".repeat(40) }, origin));
  pkg.files["../other.js"] = "invalid";
  await assert.rejects(extensionBundle(pkg, origin));
  assert.throws(() => makeZip([{ name: "/abs.js", data: new Uint8Array() }]));
});

test("the manifest cannot grant a wildcard or untrusted application origin", () => {
  for (const bad of ["http://price.example", origin + "/x", origin + "/", "ftp://x", "javascript:alert(1)", "", "https://*.example"])
    assert.throws(() => instanceManifest("{}", bad, []), /invalide/);
  assert.equal(validInstance("http://localhost:8080"), true);
});

test("jobs never reveal the lease or credentials and only a matching price is accepted", () => {
  const message = bridge.jobMessage("job", { ...connector, search: { version: 1, targets: [] } }, plan);
  assert.equal(message.search, undefined);
  assert.deepEqual(message.items, [{ product_id: 4, ean: reading.ean }]);
  assert.ok(!JSON.stringify(message).includes("lease"));
  for (const mismatch of [{ ean: "10000000" }, { store_key: "shop-2" }, { product_id: 3 }, { currency: "USD" },
    { price: 0 }, { price: Infinity }, { available: null }, { outcome: "not_sold" }])
    assert.equal(bridge.readingBody(plan, { ...reading, ...mismatch }), null);
  assert.equal(bridge.readingBody(plan, reading).lease, plan.items[0].lease);
});

test("search capabilities never leak into strict backend price-plan requests", async () => {
  browser((request, reply) => { if (request.type === "ping") reply({ type: "pong", search: { version: 1, targets: [] } }); });
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(url, "/api/v2/extension/plan");
    assert.deepEqual(Object.keys(JSON.parse(init.body)).sort(), ["connector_id", "product_ids", "revision", "store_ids", "version"]);
    return Response.json({ job: null });
  };
  await bridge.collectPrices([{ product_ids: [4], store_ids: [45] }], new AbortController().signal, () => {});
  assert.equal(calls, 1);
});

function browser(callback) {
  const listeners = new Set();
  globalThis.window = { location: { origin }, setTimeout, clearTimeout,
    addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn),
    postMessage: (request, to) => {
      assert.equal(to, origin);
      const reply = (data, from = origin) => {
        for (const listener of listeners) listener({ source: window, origin: from,
          data: { id: request.id, source: "pc-ext", ...connector, ...data } });
      };
      callback(request, reply);
    } };
  return listeners;
}

test("origin, job and connector must match, duplicate progress only writes once, completion waits for the server", async () => {
  const listeners = browser((request, reply) => {
    assert.equal(request.type, "refresh");
    const wrong = { type: "progress", item: { ...reading, price: 99 } };
    reply(wrong, "https://foreign.example");
    reply({ ...wrong, id: "unrelated" });
    reply({ ...wrong, connector_id: "other" });
    reply({ type: "progress", item: reading });
    reply({ type: "progress", item: reading });
    reply({ type: "done" });
  });
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(url, "/api/v2/extension/readings");
    assert.equal(JSON.parse(init.body).price, 2.95);
    await new Promise(resolve => setTimeout(resolve, 10));
    return Response.json({ saved: true });
  };
  assert.deepEqual(await bridge.runJob(connector, plan, new AbortController().signal), { saved: 1, reason: "" });
  assert.equal(calls, 1);
  assert.equal(listeners.size, 0);
});

test("no request for an empty selection and no retailer job for a fresh price", async () => {
  const messages = [], plans = [];
  browser((request, reply) => { messages.push(request.type); if (request.type === "ping") reply({ type: "pong" }); });
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "/api/v2/extension/plan");
    plans.push(JSON.parse(init.body));
    return Response.json({ job: null });
  };
  const collect = (product_ids, store_ids) => bridge.collectPrices([{ product_ids, store_ids }], new AbortController().signal, () => {});
  await collect([1], []);
  await collect([], [2]);
  assert.deepEqual(messages, []);
  await collect(Array.from({ length: 11 }, (_, i) => i + 1), [2]);
  assert.deepEqual(messages, ["ping"]);
  assert.deepEqual(plans.map(p => p.product_ids.length), [10, 1]);
});
