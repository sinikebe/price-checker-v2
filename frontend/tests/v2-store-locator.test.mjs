import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadModule } from './fixtures/react-harness.mjs';

const api = await loadModule('v2-store-locator.ts');
const connector = { connector_id: 'demo', version: '1.0.0', revision: 'a'.repeat(40) };
const target = { adapter: 'shop', label: 'Magasin test', channel: 'drive', site_origin: 'https://retail.example' };
const source = { connector, target }, address = '10 rue Publique, 75001 Paris';
const store = { key: 'name-address', name: 'Magasin Alpha', address: '12 rue Publique', distance_km: 1.2, channel: 'drive', services: ['Drive piéton'], identification: 'name_address' };
const result = { kind: 'stores', address, stores: [store], source_url: 'https://retail.example/courses', partial: false, skipped: 0 };

test('only bounded, supported website lookup capabilities are offered', () => {
  assert.deepEqual(api.locationSources([connector]), []);
  assert.deepEqual(api.locationSources([{ ...connector, store_locator: { version: 2, targets: [target] } }]), []);
  assert.equal(api.locationSources([{ ...connector, store_locator: { version: 1, targets: [target, target, { ...target, site_origin: 'javascript:alert(1)' }] } }]).length, 1);
});
test('locations reject foreign links, wrong modes, duplicate identity and malformed distances', () => {
  assert.deepEqual(api.readLocationResult(result, target), result);
  for (const bad of [{ source_url: 'https://evil.example' }, { source_url: 'https://user:pass@retail.example' }, { stores: [store, store] }, { stores: [{ ...store, channel: 'delivery' }] },
    { stores: [{ ...store, distance_km: NaN }] }, { stores: [{ ...store, distance_km: -1 }] }, { stores: [{ ...store, identification: 'guessed' }] }])
    assert.throws(() => api.readLocationResult({ ...result, ...bad }, target), /invalid_result/);
  assert.deepEqual(api.readLocationResult({ kind: 'addresses', addresses: [address], source_url: result.source_url }, target).addresses, [address]);
});
test('saved choices are isolated by account and keep site distances tied to the searched address', () => {
  const values = new Map(), storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const selected = { target, store, source_url: result.source_url, originAddress: address };
  api.writeOnlineStores(storage, 3, { version: 1, query: address, selected: [selected, selected], result: { target, data: result, date: '2026-01-01T10:00:00Z' } });
  const saved = api.readOnlineStores(storage, 3);
  assert.equal(saved.selected.length, 1); assert.equal(saved.selected[0].originAddress, address);
  assert.equal(saved.result.data.stores[0].distance_km, 1.2);
  assert.equal(api.readOnlineStores(storage, 30).selected.length, 0); assert.equal(api.readOnlineStores(storage, null).query, '');
  assert.throws(() => api.writeOnlineStores({ setItem() { throw new Error('quota'); } }, 3, saved), /quota/);
  api.writeOnlineStores(storage, 3, api.forgetOnlineAddress(saved));
  const forgotten = api.readOnlineStores(storage, 3);
  assert.equal(forgotten.query, ''); assert.equal(forgotten.result, null); assert.equal(forgotten.selected.length, 1);
  assert.equal(forgotten.selected[0].originAddress, ''); assert.ok(!JSON.stringify(forgotten).includes(address));
});
function browser(respond) {
  const listeners = new Set(), sent = [];
  globalThis.fetch = () => { throw new Error('No direct retailer or backend request'); };
  globalThis.window = { location: { origin: 'http://127.0.0.1:5173' }, setTimeout, clearTimeout,
    addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn),
    postMessage: (request, to) => { sent.push(request); assert.equal(to, window.location.origin); respond(request, (data, origin = to) => [...listeners].forEach(fn => fn({ source: window, origin,
      data: { source: 'pc-ext', ...connector, id: request.id, ...data } }))); }
  };
  return { listeners, sent };
}
test('lookup accepts only the matching window, origin, revision and request, without network writes', async () => {
  const b = browser((request, reply) => {
    assert.equal(request.type, 'locate-stores'); assert.equal(request.address, address);
    reply({ type: 'store-locations', ...result }, 'https://elsewhere.example');
    reply({ type: 'store-locations', ...result, revision: 'b'.repeat(40) });
    reply({ type: 'store-locations', ...result, id: 'another' });
    reply({ type: 'store-locations', ...result });
  });
  assert.deepEqual(await api.locateStores(source, address, undefined, new AbortController().signal), result);
  assert.equal(b.sent.length, 1); assert.equal(b.listeners.size, 0);
});
test('challenge stops and cancellation/timeout remove listeners without retrying lookup', async () => {
  let b = browser((_, reply) => reply({ type: 'aborted', reason: 'challenge' }));
  await assert.rejects(api.locateStores(source, address, undefined, new AbortController().signal), /challenge/); assert.equal(b.sent.length, 1);
  b = browser(() => {}); const c = new AbortController(); const pending = api.locateStores(source, address, undefined, c.signal); c.abort();
  await assert.rejects(pending, /cancelled/); assert.equal(b.listeners.size, 0); assert.deepEqual(b.sent.map(row => row.type), ['locate-stores', 'cancel']);
  b = browser(() => {}); await assert.rejects(api.locateStores(source, address, undefined, new AbortController().signal, 5), /timeout/); assert.equal(b.listeners.size, 0);
});
