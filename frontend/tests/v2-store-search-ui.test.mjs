import assert from "node:assert/strict";
import { test } from "node:test";
import { act, fire, h, loadModule, render, settle, startDom } from "./fixtures/react-harness.mjs";

const source = { key: "shop", target: { label: "Magasin test" } };
const item = { ean: "3560070937059", name: "Mayonnaise", brand: "Test", quantity: "470 g", available: true, price: 1.47, unit_price_label: "3.13 €/kg", url: "https://retail.example/p" };
const result = { context: { name: "Session test", channel: "delivery", verified: false }, items: [item], partial: false, skipped: 0 };
const button = name => [...document.querySelectorAll("button")].find(el => el.textContent === name);
async function setup(search = async () => result, sources = [source], resolve = async row => ({ ...row, ean: item.ean })) {
  startDom(); const calls = [], choices = [], resolutions = [], selected = new Set(); let released = 0;
  const selection = { locked: false, selected: p => selected.has(p.ean), choose: (p, checked) => { choices.push(p); p.forEach(row => checked ? selected.add(row.ean) : selected.delete(row.ean)); }, beginCollection: () => () => released++ };
  const { default: Component } = await loadModule("V2StoreSearch.tsx", {
    "react-router-dom": { Link: ({ to, children }) => h("a", { href: to }, children) },
    "./v2-store-search": { discoverStoreSearch: async () => sources, storeCandidate: p => p,
      searchProblem: e => e.message, searchStore: async (...args) => { calls.push(args); return search(...args); },
      resolveStoreProduct: async (_source, row, signal) => { resolutions.push(row); return resolve(row, signal); } }
  });
  const view = await render(h(Component, { query: "mayonnaise", selection })); await settle();
  return { Component, view, selection, calls, choices, resolutions, released: () => released };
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
test('a store catalogue labels both services without claiming a confirmed delivery choice', async () => {
  const s = await setup(async () => ({ ...result, context: { name: 'Point A', channel: 'delivery', verified: true, channel_verified: false,
    identification: 'store_id', store_key: 'a', catalogue_channels: ['drive', 'delivery'] } }));
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  assert.match(document.body.textContent, /Drive \/ Livraison · Catalogue du magasin/);
  assert.match(document.body.textContent, /avant le choix du mode et du créneau/);
  assert.match(document.body.textContent, /Magasin identifié/);
  assert.ok(!document.body.textContent.includes('Destination de livraison'));
  await fire(button('Épingler les 1 résultats affichés'), 'click'); assert.equal(s.choices[0][0].ean, item.ean);
  await s.view.unmount();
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

test('search does not load product sheets; choosing a card resolves its EAN before pinning', async () => {
  const deferred = { ...item, ean: '', reference: 'C1' };
  const s = await setup(async () => ({ ...result, items: [deferred] }));
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  assert.equal(s.resolutions.length, 0); assert.match(document.body.textContent, /EAN à vérifier/);
  await fire(button('Épingler les 1 résultats affichés'), 'click'); await settle();
  assert.equal(s.resolutions.length, 1); assert.equal(s.choices[0][0].ean, item.ean); assert.equal(s.released(), 2);
  await s.view.unmount();
});
test('multiple EANs are offered individually and never all pinned by an ambiguous sheet', async () => {
  const deferred = { ...item, ean: '', reference: 'C1' }, eans = ['3596710545766', '8715700421957'];
  const s = await setup(async () => ({ ...result, items: [deferred] }), [source], async row => ({ ...row, ean_options: eans }));
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  await fire(button('Épingler les 1 résultats affichés'), 'click'); await settle();
  assert.equal(s.choices.length, 0); assert.match(document.body.textContent, /Plusieurs EAN sur cette fiche/);
  const checkbox = [...document.querySelectorAll('label')].find(el => el.textContent === `EAN ${eans[1]}`).querySelector('input');
  checkbox.checked = true; await fire(checkbox, 'click'); await settle();
  assert.equal(s.choices.length, 1); assert.equal(s.choices[0][0].ean, eans[1]);
  await s.view.unmount();
});

test('mass selection resolves at most five unknown references per click and resumes with the next ones', async () => {
  const pending = Array.from({ length: 100 }, (_, i) => ({ ...item, ean: '', reference: `C${i + 1}` }));
  const s = await setup(async () => ({ ...result, items: [item, ...pending] }), [source],
    async row => ({ ...row, ean: `ean-${row.reference}` }));
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  await fire(button('Épingler et vérifier 5 fiches maximum'), 'click'); await settle();
  assert.deepEqual(s.resolutions.map(row => row.reference), ['C1', 'C2', 'C3', 'C4', 'C5']);
  assert.ok(s.selection.selected(item));
  assert.match(document.body.textContent, /95 restent à vérifier/);
  await fire(button('Épingler et vérifier 5 fiches maximum'), 'click'); await settle();
  assert.deepEqual(s.resolutions.slice(5).map(row => row.reference), ['C6', 'C7', 'C8', 'C9', 'C10']);
  assert.equal(s.resolutions.length, 10); assert.match(document.body.textContent, /90 restent à vérifier/);
  await s.view.unmount();
});

test('mass selection keeps every already identified result without loading any product sheet', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ ...item, ean: `ean-${i}` }));
  const s = await setup(async () => ({ ...result, items }));
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  await fire(button('Épingler les 100 résultats affichés'), 'click'); await settle();
  assert.equal(s.resolutions.length, 0); assert.equal(s.choices[0].length, 100);
  await s.view.unmount();
});

test('a failed product does not block later batches and is retried only explicitly', async () => {
  for (const error of ['missing_ean', 'product_unavailable', 'wrong_product']) {
    let failing = true;
    const items = Array.from({ length: 8 }, (_, i) => ({ ...item, ean: '', reference: `C${i + 1}` }));
    const s = await setup(async () => ({ ...result, items }), [source], async row => {
      if (row.reference === 'C1' && failing) throw new Error(error);
      return { ...row, ean: `ean-${row.reference}` };
    });
    await fire(button('Chercher dans ce magasin'), 'click'); await settle();
    await fire(button('Épingler et vérifier 5 fiches maximum'), 'click'); await settle();
    assert.deepEqual(s.resolutions.map(row => row.reference), ['C1', 'C2', 'C3', 'C4', 'C5']);
    assert.match(document.body.textContent, /3 restent à vérifier/);
    assert.match(document.body.textContent, new RegExp(error));
    await fire(button('Épingler les 8 résultats affichés'), 'click'); await settle();
    assert.deepEqual(s.resolutions.slice(5).map(row => row.reference), ['C6', 'C7', 'C8']);
    assert.equal(button('Épingler les 8 résultats affichés').disabled, true);
    failing = false;
    await fire(button('Réessayer cette fiche'), 'click'); await settle();
    assert.equal(s.resolutions.at(-1).reference, 'C1'); assert.equal(s.resolutions.length, 9);
    assert.ok(s.selection.selected({ ean: 'ean-C1' })); assert.equal(button('Réessayer cette fiche'), undefined);
    await s.view.unmount();
  }
});

test('site and context failures halt the batch without marking a product as permanently failed', async () => {
  for (const error of ['challenge', 'wrong_store', 'context_changed', 'site_error']) {
    const items = [1, 2, 3].map(id => ({ ...item, ean: '', reference: `C${id}` }));
    const s = await setup(async () => ({ ...result, items }), [source], async () => { throw new Error(error); });
    await fire(button('Chercher dans ce magasin'), 'click'); await settle();
    await fire(button('Épingler les 3 résultats affichés'), 'click'); await settle();
    assert.equal(s.resolutions.length, 1); assert.equal(s.choices.length, 0);
    assert.match(document.querySelector('[role="alert"]').textContent, new RegExp(error));
    assert.equal(button('Réessayer cette fiche'), undefined);
    await s.view.unmount();
  }
});
test('changing the query during resolution prevents late additions to the pinned selection', async () => {
  let finish;
  const s = await setup(async () => ({ ...result, items: [{ ...item, ean: '', reference: 'C1' }] }), [source], () => new Promise(resolve => finish = resolve));
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  await fire(button('Épingler les 1 résultats affichés'), 'click');
  await s.view.update(h(s.Component, { query: 'moutarde', selection: s.selection }));
  await act(async () => finish(item)); await settle();
  assert.equal(s.choices.length, 0); assert.equal(s.released(), 2); await s.view.unmount();
});

test('cancelling a resolution clears its progress message and preserves the existing selection', async () => {
  const s = await setup(async () => ({ ...result, items: [{ ...item, ean: '', reference: 'C1' }] }), [source],
    (_row, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')))));
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  await fire(button('Épingler les 1 résultats affichés'), 'click');
  await fire(button('Annuler'), 'click'); await settle();
  assert.match(document.body.textContent, /Vérification annulée/);
  assert.ok(!document.body.textContent.includes('Vérification de Mayonnaise…'));
  assert.equal(s.choices.length, 0); assert.equal(button('Annuler'), undefined);
  await s.view.unmount();
});
test('switching from drive to delivery hides old offers and shows a destination, not a physical store', async () => {
  const deliverySource = { ...source, key: 'delivery', target: { label: 'Livraison Paris' } };
  const s = await setup(async selected => selected.key === 'delivery'
    ? { ...result, context: { name: 'Livraison Paris', channel: 'delivery', verified: false, identification: 'delivery_area' }, items: [{ ...item, price: 1.77, unit_price_label: '3.77 €/kg' }] }
    : { ...result, context: { name: 'Drive Paris', channel: 'drive', verified: true } }, [source, deliverySource]);
  await fire(button('Chercher dans ce magasin'), 'click'); await settle(); assert.match(document.body.textContent, /3.13 €/);
  const select = document.querySelector('select'); select.querySelector('option[value="delivery"]').selected = true; await fire(select, 'change'); await settle();
  assert.ok(!document.body.textContent.includes('3.13 €/')); assert.equal(s.calls.length, 1);
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  assert.match(document.body.textContent, /Destination de livraison/); assert.match(document.body.textContent, /3.77 €/);
  assert.ok(!document.body.textContent.includes('Magasin identifié')); await s.view.unmount();
});
