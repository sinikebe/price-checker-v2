import assert from "node:assert/strict";
import { test } from "node:test";
import { act, fire, h, loadModule, render, settle, startDom } from "./fixtures/react-harness.mjs";

const source = { key: "shop", target: { label: "Magasin test" } };
const item = { ean: "3560070937059", name: "Mayonnaise", brand: "Test", quantity: "470 g", available: true, price: 1.47, unit_price_label: "3.13 €/kg", url: "https://retail.example/p" };
const result = { context: { name: "Session test", channel: "delivery", verified: false }, items: [item], partial: false, skipped: 0 };
const button = name => [...document.querySelectorAll("button")].find(el => el.textContent === name);
async function setup(search = async () => result, sources = [source], resolve = async row => ({ ...row, ean: item.ean })) {
  startDom(); const calls = [], choices = [], resolutions = [], detections = [], selected = new Set(); let released = 0, available = sources;
  const selection = { locked: false, selected: p => selected.has(p.ean), choose: (p, checked) => { choices.push(p); p.forEach(row => checked ? selected.add(row.ean) : selected.delete(row.ean)); }, beginCollection: () => () => released++ };
  const { default: Component } = await loadModule("V2StoreSearch.tsx", {
    "react-router-dom": { Link: ({ to, children }) => h("a", { href: to }, children) },
    "./v2-store-search": { discoverStoreSearch: async () => { detections.push(1); return available; }, storeCandidate: p => p,
      searchProblem: e => e.message, searchStore: async (...args) => { calls.push(args); return search(...args); },
      resolveStoreProduct: async (_source, row, signal) => { resolutions.push(row); return resolve(row, signal); } }
  });
  const view = await render(h(Component, { query: "mayonnaise", selection })); await settle();
  return { Component, view, selection, calls, choices, resolutions, detections, released: () => released, detects: next => { available = next; } };
}
const pendingItems = count => Array.from({ length: count }, (_, i) => ({ ...item, ean: '', reference: `C${i + 1}` }));
const storesChanged = key => { const event = new window.Event('storage'); event.key = key; return act(async () => { window.dispatchEvent(event); }); };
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
  for (const error of ['missing_ean', 'product_unavailable', 'wrong_product', 'invalid_result']) {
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

test('a sheet that never answers stops its batch but not the following ones', async () => {
  for (const error of ['not_ready', 'timeout', 'reason from a later extension']) {
    const s = await setup(async () => ({ ...result, items: pendingItems(7) }), [source], async row => {
      if (row.reference === 'C1') throw new Error(error);
      return { ...row, ean: `ean-${row.reference}` };
    });
    await fire(button('Chercher dans ce magasin'), 'click'); await settle();
    await fire(button('Épingler et vérifier 5 fiches maximum'), 'click'); await settle();
    assert.deepEqual(s.resolutions.map(row => row.reference), ['C1']);
    assert.match(document.querySelector('[role="alert"]').textContent, new RegExp(error));
    assert.ok(document.querySelector('.v2-store-results li').textContent.includes(error));
    await fire(button('Épingler et vérifier 5 fiches maximum'), 'click'); await settle();
    assert.deepEqual(s.resolutions.slice(1).map(row => row.reference), ['C2', 'C3', 'C4', 'C5', 'C6']);
    assert.ok(s.selection.selected({ ean: 'ean-C2' })); assert.ok(button('Réessayer cette fiche'));
    await s.view.unmount();
  }
});
test('the summary of a batch counts the failures apart from the verified sheets', async () => {
  for (const [failed, summary] of [[5, /0 fiche vérifiée, 5 en échec\. 3 restent/], [4, /1 fiche vérifiée, 4 en échec\. 3 restent/], [0, /5 fiches vérifiées\. 3 restent/]]) {
    const s = await setup(async () => ({ ...result, items: pendingItems(8) }), [source], async row => {
      if (Number(row.reference.slice(1)) <= failed) throw new Error('missing_ean');
      return { ...row, ean: `ean-${row.reference}` };
    });
    await fire(button('Chercher dans ce magasin'), 'click'); await settle();
    await fire(button('Épingler et vérifier 5 fiches maximum'), 'click'); await settle();
    assert.match(document.querySelector('[role="status"]').textContent, summary);
    await s.view.unmount();
  }
});
test('a second click before the screen is updated starts neither a second search nor a second batch', async () => {
  const s = await setup(async () => ({ ...result, items: pendingItems(12) }), [source], async row => ({ ...row, ean: `ean-${row.reference}` }));
  const twice = name => act(async () => { for (let i = 0; i < 2; i++) button(name).dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true })); });
  await twice('Chercher dans ce magasin'); await settle();
  assert.equal(s.calls.length, 1);
  await twice('Épingler et vérifier 5 fiches maximum'); await settle();
  assert.deepEqual(s.resolutions.map(row => row.reference), ['C1', 'C2', 'C3', 'C4', 'C5']);
  assert.equal(s.released(), 2); await s.view.unmount();
});
test('brand filters are frozen while a batch is being verified', async () => {
  let finish;
  const s = await setup(async () => ({ ...result, items: pendingItems(2).map((row, i) => ({ ...row, brand: `Marque ${i}` })) }), [source],
    row => new Promise(resolve => { finish = () => resolve({ ...row, ean: `ean-${row.reference}` }); }));
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  const frozen = () => document.querySelector('.v2-store-brands').hasAttribute('disabled');
  assert.equal(frozen(), false);
  await fire(button('Épingler les 2 résultats affichés'), 'click'); assert.equal(frozen(), true);
  await act(async () => finish()); await settle(); assert.equal(frozen(), true);
  await act(async () => finish()); await settle(); assert.equal(frozen(), false);
  await s.view.unmount();
});
test('a store change coming from another tab stops the batch and reads the choices again', async () => {
  const other = { ...source, key: 'other', target: { label: 'Autre magasin' } }; let finish;
  const s = await setup(async () => ({ ...result, items: pendingItems(3) }), [source, other],
    row => new Promise(resolve => { finish = () => resolve({ ...row, ean: `ean-${row.reference}` }); }));
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  await fire(button('Épingler les 3 résultats affichés'), 'click');
  await storesChanged('v2:online-stores:7'); await settle();
  assert.equal(s.detections.length, 1); assert.ok(button('Annuler'));
  s.detects([other]); await storesChanged('v2:online-stores:guest'); await act(async () => finish()); await settle();
  assert.equal(s.detections.length, 2); assert.deepEqual(s.resolutions.map(row => row.reference), ['C1']);
  assert.equal(s.choices.length, 0); assert.match(document.body.textContent, /Vérification annulée/);
  assert.deepEqual([...document.querySelectorAll('option')].map(option => option.textContent), ['Autre magasin']);
  assert.equal(document.querySelectorAll('.v2-store-results li').length, 0);
  await s.view.unmount();
});
test('no batch can start for the previous store while the choices are being read again', async () => {
  const s = await setup(async () => ({ ...result, items: pendingItems(3) }));
  await fire(button('Chercher dans ce magasin'), 'click'); await settle();
  let answer; s.detects(new Promise(resolve => { answer = resolve; }));
  await storesChanged('v2:online-stores:guest');
  assert.match(document.body.textContent, /Détection de l’extension…/);
  assert.ok(!button('Épingler les 3 résultats affichés'));
  assert.equal(document.querySelectorAll('.v2-store-results input').length, 0);
  await act(async () => answer([source])); await settle();
  assert.equal(document.querySelectorAll('.v2-store-results li').length, 3); assert.equal(s.resolutions.length, 0);
  await s.view.unmount();
});
test('the keyboard focus returns to the row after its sheet has been read, unless the visitor has moved it', async () => {
  const eans = ['3596710545766', '8715700421957'];
  for (const [answer, moved, expected] of [
    [row => ({ ...row, ean: item.ean }), false, 'Mayonnaise'],
    [row => ({ ...row, ean_options: eans }), false, `EAN ${eans[0]}`],
    [() => { throw new Error('missing_ean'); }, false, 'Réessayer cette fiche'],
    [row => ({ ...row, ean: item.ean }), true, null],
  ]) {
    let finish; const read = new Promise(resolve => { finish = resolve; });
    const s = await setup(async () => ({ ...result, items: pendingItems(2) }), [source], async row => { await read; return answer(row); });
    await fire(button('Chercher dans ce magasin'), 'click'); await settle();
    const box = document.querySelectorAll('.v2-store-results input')[1], focused = [];
    // linkedom has no focus: the test gives the focused element, as a browser does. It is the page once the control is disabled.
    let active = box; Object.defineProperty(document, 'activeElement', { get: () => active });
    window.HTMLElement.prototype.focus = function focus() { focused.push(this); };
    box.checked = true; await fire(box, 'click'); assert.ok(box.hasAttribute('disabled'));
    active = moved ? document.querySelector('a') : document.body;
    await act(async () => finish()); await settle();
    assert.equal(s.resolutions.length, 1); assert.equal(focused.length, expected ? 1 : 0);
    if (expected) {
      assert.ok((focused[0].closest('label') ?? focused[0]).textContent.startsWith(expected));
      assert.ok(focused[0].closest('li') === document.querySelectorAll('.v2-store-results li')[1]);
    }
    await s.view.unmount();
  }
});
