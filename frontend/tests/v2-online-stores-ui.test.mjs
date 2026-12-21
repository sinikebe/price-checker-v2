import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, fire, h, loadModule, render, settle, startDom } from './fixtures/react-harness.mjs';

const api = await loadModule('v2-store-locator.ts');
const target = { adapter: 'shop', label: 'Enseigne test', channel: 'drive', site_origin: 'https://retail.example' };
const connector = { connector_id: 'demo', revision: 'a'.repeat(40), version: '1.0.0', store_locator: { version: 1, targets: [target] } };
const address = '10 rue Publique, 75001 Paris';
const store = { key: 'alpha', name: 'Magasin Alpha', address: '12 rue Publique', distance_km: 1.2, channel: 'drive', services: ['Drive piéton'], identification: 'name_address' };
const result = { kind: 'stores', address, stores: [store, { ...store, key: 'beta', name: 'Magasin Beta', distance_km: 8 }], source_url: 'https://retail.example/courses', partial: false, skipped: 0 };
const button = name => [...document.querySelectorAll('button')].find(el => el.textContent === name);
const searchButton = () => button('Rechercher sur Enseigne test · Drive');
async function setup({ lookup = async () => result, initial, failSave = false, sources = [connector], onAddress = () => {} } = {}) {
  startDom(); const calls = [], writes = [], values = new Map(initial ? [[api.onlineStoresKey(7), JSON.stringify(initial)]] : []);
  globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem(key, value) { if (failSave) throw new Error('quota'); values.set(key, value); writes.push(key); } };
  const { default: Component } = await loadModule('V2OnlineStoresSettings.tsx', {
    './v2-extension-bridge': { detectExtensions: async () => sources },
    './v2-nearby-stores': { distanceLabel: value => `${value} km` },
    './v2-store-search': { searchProblem: error => error.message },
    './v2-store-locator': { ...api, locateStores: (...args) => { calls.push(args); return lookup(...args); } }
  });
  let props = { userId: 7, address, radius: 5, onAddress };
  const view = await render(h(Component, props)); await settle();
  return { view, calls, writes, values, update: async changes => { props = { ...props, ...changes }; await view.update(h(Component, props)); await settle(); } };
}

test('saved drive and delivery for the same outlet remain distinguishable after reopening', async () => {
  const selected = ['drive', 'delivery'].map(channel => ({ target: { ...target, channel },
    store: { ...store, channel, services: ['Livraison', 'Drive'] }, source_url: result.source_url, originAddress: address }));
  const s = await setup({ initial: { version: 1, query: address, selected, result: null } });
  const rows = [...document.querySelectorAll('li')]; assert.equal(rows.length, 2);
  const labels = rows.map(row => row.querySelector('input').getAttribute('aria-label'));
  assert.notEqual(labels[0], labels[1]); assert.match(labels[0], /Drive/); assert.match(labels[1], /Livraison/);
  assert.equal(rows[0].querySelector('.v2-store-mode-drive').textContent, 'Drive');
  assert.equal(rows[1].querySelector('.v2-store-mode-delivery').textContent, 'Livraison');
  assert.ok(searchButton().classList.contains('v2-store-mode-drive'));
  await s.view.unmount();
});
test('address is sent only on explicit search, results are filtered by site distance and choices persist', async () => {
  const s = await setup(); assert.equal(s.calls.length, 0); assert.equal(s.writes.length, 0);
  await fire(searchButton(), 'click'); await settle();
  assert.equal(s.calls.length, 1); assert.match(document.body.textContent, /Magasin Alpha/); assert.ok(!document.body.textContent.includes('Magasin Beta'));
  const check = document.querySelector('input[type="checkbox"]'); check.checked = true; await fire(check, 'click'); await settle();
  assert.equal(api.readOnlineStores(localStorage, 7).selected.length, 1);
  await s.update({ radius: 10 }); assert.match(document.body.textContent, /Magasin Beta/); assert.equal(s.calls.length, 1);
  await s.update({ address: '20 autre rue, 75002 Paris' }); assert.match(document.body.textContent, /Distance à actualiser/); assert.ok(!document.body.textContent.includes('Magasin Beta'));
  await s.view.unmount();
});
test('ambiguous addresses are confirmed before stores are shown', async () => {
  const s = await setup({ lookup: async (_source, _address, selected) => selected ? result : { kind: 'addresses', addresses: [address], source_url: result.source_url } });
  await fire(searchButton(), 'click'); await settle();
  assert.match(document.body.textContent, /Choisissez l’adresse/); assert.equal(s.writes.length, 0);
  await fire(button(address), 'click'); await settle();
  assert.equal(s.calls[1][2], address); assert.match(document.body.textContent, /Magasin Alpha/);
  await s.view.unmount();
});
test('changing address cancels an outstanding request and rejects its late results', async () => {
  let resolve;
  const s = await setup({ lookup: () => new Promise(done => resolve = done) });
  await fire(searchButton(), 'click'); await s.update({ address: 'Autre adresse en France' });
  assert.equal(s.calls[0][3].aborted, true);
  await act(async () => resolve(result)); await settle();
  assert.equal(s.writes.length, 0); assert.ok(!document.body.textContent.includes('Magasin Alpha')); await s.view.unmount();
});
test('lookup or storage failures preserve previously saved choices', async () => {
  const selected = { target, store, source_url: result.source_url, originAddress: address };
  const initial = { version: 1, query: address, selected: [selected], result: null };
  let s = await setup({ initial, lookup: async () => { throw new Error('challenge'); } });
  await fire(searchButton(), 'click'); await settle(); assert.match(document.body.textContent, /challenge/); assert.match(document.body.textContent, /Magasin Alpha/); assert.equal(s.writes.length, 0); await s.view.unmount();
  s = await setup({ initial, failSave: true }); await fire(searchButton(), 'click'); await settle();
  assert.match(document.body.textContent, /Enregistrement local impossible/); assert.equal(s.writes.length, 0); assert.equal(api.readOnlineStores(localStorage, 7).selected.length, 1); await s.view.unmount();
});

test('city-based searches explain approximate distances and keep the original street address', async () => {
  const municipal = { ...target, location_precision: 'city' }, city = 'Paris 75001', addresses = [];
  const data = { ...result, stores: [{ ...store, distance_origin: { label: city, precision: 'city' } }] };
  const s = await setup({ sources: [{ ...connector, store_locator: { version: 1, targets: [municipal] } }], onAddress: value => addresses.push(value),
    lookup: async (_source, query, selected) => { assert.equal(query, address); return selected ? data : { kind: 'addresses', addresses: [city], source_url: result.source_url }; } });
  assert.match(document.body.textContent, /distances sont approximatives/);
  await fire(searchButton(), 'click'); await settle(); assert.match(document.body.textContent, /Choisissez la commune/);
  await fire(button(city), 'click'); await settle();
  assert.match(document.body.textContent, /Depuis Paris 75001 \(commune\)/);
  assert.deepEqual(addresses, [address]);
  const checkbox = document.querySelector('input[type="checkbox"]'); checkbox.checked = true; await fire(checkbox, 'click'); await settle();
  assert.equal(api.readOnlineStores(localStorage, 7).selected[0].store.distance_origin.label, city);
  await s.view.unmount();
});
test('delivery destinations ignore the pickup radius and never display a fictitious kilometre distance', async () => {
  const deliveryTarget = { ...target, channel: 'delivery' };
  const destination = { ...store, name: 'Livraison Paris', channel: 'delivery', identification: 'delivery_area', delivery_area: { city: 'Paris', postcode: '75001' }, distance_km: null };
  const s = await setup({ sources: [{ ...connector, store_locator: { version: 1, targets: [target, deliveryTarget] } }],
    lookup: async () => ({ ...result, stores: [destination] }) });
  await fire(button('Rechercher sur Enseigne test · Livraison'), 'click'); await settle();
  assert.match(document.body.textContent, /Zone de livraison/); assert.ok(!document.body.textContent.includes('null km'));
  const check = document.querySelector('input[type="checkbox"]'); check.checked = true; await fire(check, 'click'); await settle();
  await s.update({ radius: 0 }); assert.match(document.body.textContent, /Livraison Paris/);
  assert.equal(api.readOnlineStores(localStorage, 7).selected[0].target.channel, 'delivery');
  await s.view.unmount();
});

test('a physical delivery store keeps its actual distance but is not excluded by the pickup radius', async () => {
  const deliveryTarget = { ...target, channel: 'delivery' }, deliveryStore = { ...store, channel: 'delivery', distance_km: 8, identification: 'store_id', services: ['Drive', 'Livraison'] };
  const s = await setup({ sources: [{ ...connector, store_locator: { version: 1, targets: [deliveryTarget] } }],
    lookup: async () => ({ ...result, stores: [deliveryStore] }) });
  await fire(button('Rechercher sur Enseigne test · Livraison'), 'click'); await settle();
  assert.match(document.body.textContent, /Magasin Alpha/); assert.match(document.body.textContent, /8 km/);
  assert.ok(!document.body.textContent.includes('Hors rayon')); assert.ok(!document.body.textContent.includes('Zone de livraison'));
  const check = document.querySelector('input[type="checkbox"]'); check.checked = true; await fire(check, 'click'); await settle();
  assert.equal(api.readOnlineStores(localStorage, 7).selected[0].store.identification, 'store_id');
  await s.update({ radius: 0 }); assert.match(document.body.textContent, /Magasin Alpha/);
  await s.view.unmount();
});
