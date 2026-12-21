import { useEffect, useRef, useState } from "react";
import { detectExtensions } from "./v2-extension-bridge";
import { distanceLabel } from "./v2-nearby-stores";
import { searchProblem } from "./v2-store-search";
import { EMPTY_ONLINE_STORES, forgetOnlineAddress, locateStores, locationSources, onlineStoresKey, readOnlineStores, savedStoreKey, writeOnlineStores,
  type LocationSource, type OnlineStorePreferences, type SavedStore } from "./v2-store-locator";

export default function V2OnlineStoresSettings({ userId, address, radius, onAddress }: {
  userId: number | null; address: string; radius: number; onAddress: (value: string) => void;
}) {
  const [initial] = useState(() => {
    try { return { value: readOnlineStores(localStorage, userId), error: "" }; }
    catch { return { value: EMPTY_ONLINE_STORES, error: "Impossible de lire les magasins enregistrés dans ce navigateur." }; }
  });
  const [prefs, setPrefs] = useState(initial.value), current = useRef(prefs);
  const [sources, setSources] = useState<LocationSource[]>([]), [detecting, setDetecting] = useState(true);
  const [busy, setBusy] = useState(false), [error, setError] = useState(initial.error), [notice, setNotice] = useState("");
  const [choices, setChoices] = useState<{ source: LocationSource; addresses: string[] } | null>(null);
  const active = useRef<AbortController | null>(null);
  async function detect() {
    setDetecting(true);
    try { setSources(locationSources(await detectExtensions())); } finally { setDetecting(false); }
  }
  useEffect(() => { let alive = true; void detectExtensions().then(connectors => { if (alive) { setSources(locationSources(connectors)); setDetecting(false); } }); return () => { alive = false; active.current?.abort(); }; }, []);
  useEffect(() => { active.current?.abort(); active.current = null; setBusy(false); setChoices(null); }, [address]);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key !== onlineStoresKey(userId) && event.key !== null) return;
      active.current?.abort(); active.current = null; setBusy(false); setChoices(null);
      try { const next = readOnlineStores(localStorage, userId); current.current = next; setPrefs(next); onAddress(next.query); }
      catch { setError("Impossible de relire les magasins enregistrés."); }
    };
    window.addEventListener("storage", changed); return () => window.removeEventListener("storage", changed);
  }, [userId, onAddress]);
  function save(next: OnlineStorePreferences) {
    try { const clean = writeOnlineStores(localStorage, userId, next); current.current = clean; setPrefs(clean); return true; }
    catch { setError("Enregistrement local impossible. Ce changement n’a pas été conservé."); return false; }
  }
  async function search(source: LocationSource, selected?: string) {
    active.current?.abort(); const controller = new AbortController(); active.current = controller;
    setBusy(true); setError(""); setNotice(""); setChoices(null);
    try {
      const result = await locateStores(source, address, selected, controller.signal);
      if (controller.signal.aborted) return;
      if (result.kind === "addresses") { setChoices({ source, addresses: result.addresses }); return; }
      if (save({ ...current.current, query: result.address, result: { target: source.target, data: result, date: new Date().toISOString() } })) {
        onAddress(result.address); setNotice(source.target.channel === "delivery"
          ? `${result.stores.length} choix de livraison proposés par ${source.target.label}. Cochez votre destination.`
          : `${result.stores.length} magasins proposés par ${source.target.label}. Cochez vos magasins dans le rayon choisi.`);
      }
    } catch (problem) { if (!controller.signal.aborted) setError(searchProblem(problem)); }
    finally { if (active.current === controller) { active.current = null; setBusy(false); } }
  }
  function choose(row: SavedStore, checked: boolean) {
    const selected = new Map(current.current.selected.map(item => [savedStoreKey(item), item]));
    if (checked) selected.set(savedStoreKey(row), row); else selected.delete(savedStoreKey(row));
    if (selected.size > 200) { setError("Vous pouvez conserver jusqu’à 200 magasins."); return; }
    if (save({ ...current.current, selected: [...selected.values()] })) { setError(""); setNotice("Sélection enregistrée sur cet appareil."); }
  }
  const result = prefs.result, sameAddress = !!result && address === result.data.address;
  const rows = new Map(prefs.selected.map(row => [savedStoreKey(row), row]));
  if (result && sameAddress) for (const store of result.data.stores) {
    const row = { target: result.target, store, source_url: result.data.source_url, originAddress: result.data.address };
    if (store.channel === "delivery" || (store.distance_km !== null && store.distance_km <= radius) || rows.has(savedStoreKey(row))) rows.set(savedStoreKey(row), row);
  }
  const selectedKeys = new Set(prefs.selected.map(savedStoreKey));
  const groups = [...new Set([...sources.map(source => source.target.label), ...[...rows.values()].map(row => row.target.label)])];
  return <section className="v2-online-stores" aria-labelledby="v2-online-stores-title">
    <h3 id="v2-online-stores-title">Magasins proposés en ligne</h3>
    <p>La recherche ouvre un onglet sur le site de l’enseigne, lit ses magasins puis revient ici. Votre adresse lui est transmise uniquement quand vous lancez la recherche.</p>
    {detecting && <p role="status">Détection de l’extension…</p>}
    {!detecting && !sources.length && <p className="v2-shopping-stores-info">La recherche de magasins nécessite l’extension locale à jour, dans ce navigateur. Mettez-la à jour puis rechargez cette page.</p>}
    <button type="button" className="v2-shopping-text-button" onClick={() => void detect()} disabled={detecting || busy}>Détecter l’extension</button>
    {groups.map(label => {
      const group = [...rows.values()].filter(row => row.target.label === label).sort((a, b) => (a.store.distance_km ?? Infinity) - (b.store.distance_km ?? Infinity));
      const selectedCount = group.filter(row => selectedKeys.has(savedStoreKey(row))).length;
      return <section className="v2-shopping-retailer" key={label} aria-label={`${label} — magasins en ligne`}>
        <div className="v2-shopping-stores-heading"><h4>{label}</h4><span className="v2-shopping-stores-count">{selectedCount} sélectionné{selectedCount > 1 ? "s" : ""}</span></div>
        {sources.filter(source => source.target.label === label).map(source => <button type="button" className={`v2-button v2-store-mode-action v2-store-mode-${source.target.channel}`} key={`${source.connector.connector_id}:${source.target.adapter}:${source.target.channel}`}
          disabled={busy || address.trim().length < 5} onClick={() => void search(source)}>Rechercher sur {label} · {source.target.channel === "drive" ? "Drive" : "Livraison"}</button>)}
        <p className="v2-settings-note">Les points de retrait et les destinations de livraison se choisissent séparément. Leurs produits et leurs prix peuvent être différents. Le rayon concerne uniquement les points de retrait.</p>
        {sources.some(source => source.target.label === label && source.target.location_precision === "city") && <p className="v2-shopping-stores-info">Cette enseigne recherche par commune ou code postal. Confirmez la commune proposée ; les distances sont approximatives et ne partent pas de votre adresse exacte.</p>}
        <ul>{group.map(row => {
          const knownDistance = row.store.distance_km !== null && !!row.originAddress && row.originAddress === address;
          const missing = sameAddress && result?.target.adapter === row.target.adapter && result.target.channel === row.target.channel && !result.data.stores.some(store => store.key === row.store.key);
          const mode = row.target.channel === "drive" ? "Drive" : "Livraison";
          return <li key={savedStoreKey(row)} className={selectedKeys.has(savedStoreKey(row)) ? "is-selected" : ""}>
            <label><input type="checkbox" checked={selectedKeys.has(savedStoreKey(row))} aria-label={`Conserver ${row.store.name} · ${mode}, ${row.store.address}`} onChange={event => choose(row, event.target.checked)} />
              <span><strong>{row.store.name}</strong> <span className={`v2-store-mode v2-store-mode-${row.target.channel}`}>{mode}</span><small>{row.store.address}</small><small>Services proposés : {row.store.services.join(" · ")}</small>{missing && <small>Choix conservé, absent des derniers résultats · à revérifier</small>}</span></label>
            <div className="v2-shopping-store-distance"><strong>{row.store.identification === "delivery_area" ? "Zone de livraison" : knownDistance ? distanceLabel(row.store.distance_km!) : "Distance à actualiser"}</strong>
              {knownDistance && row.store.distance_origin && <small>Depuis {row.store.distance_origin.label} (commune)</small>}
              {knownDistance && row.store.channel === "drive" && row.store.distance_km! > radius && <small>Hors rayon · conservé</small>}</div>
            <div className="v2-shopping-store-links"><a href={row.source_url} target="_blank" rel="noopener noreferrer">Choisir sur le site ↗</a></div>
          </li>;
        })}</ul>
        {!group.length && result?.target.label === label && sameAddress && <p>{result.target.channel === "delivery" ? "Aucune livraison proposée pour cette destination." : "Aucun magasin proposé dans ce rayon. Essayez un rayon plus large."}</p>}
      </section>;
    })}
    {busy && <p role="status">Recherche dans le navigateur… <button className="v2-shopping-text-button" type="button" onClick={() => { active.current?.abort(); active.current = null; setBusy(false); setNotice("Recherche annulée."); }}>Annuler la recherche en ligne</button></p>}
    {choices && <fieldset className="v2-shopping-address-choices"><legend>{choices.source.target.location_precision === "city" ? "Choisissez la commune proposée par l’enseigne" : "Choisissez l’adresse proposée par l’enseigne"}</legend>{choices.addresses.map(value => <button type="button" className="v2-shopping-address-choice" key={value} onClick={() => void search(choices.source, value)}>{value}</button>)}</fieldset>}
    {result && !sameAddress && <p className="v2-shopping-stores-info">L’adresse a changé. Relancez la recherche pour actualiser les distances et les magasins proposés.</p>}
    {result && sameAddress && <p className="v2-settings-note">Recherche pour : {result.data.address}. Distances affichées par l’enseigne, recherche du {new Date(result.date).toLocaleString("fr-FR")}.{result.data.partial && " Le site fournit une liste limitée ; elle peut être incomplète dans les grands rayons."}</p>}
    {(prefs.query || prefs.selected.some(row => row.originAddress)) && <button className="v2-shopping-text-button" type="button" onClick={() => {
      active.current?.abort(); active.current = null; setBusy(false); setChoices(null);
      if (save(forgetOnlineAddress(current.current))) { onAddress(""); setNotice("Adresse de recherche effacée. Les magasins cochés sont conservés sans distance."); }
    }}>Effacer l’adresse et les résultats en ligne</button>}
    {notice && <p role="status" className="v2-schedule-success">{notice}</p>}{error && <p role="alert" className="v2-schedule-error">{error}</p>}
    <p className="v2-settings-note">Vos cases cochées enregistrent des préférences locales. Le magasin actif sur le site de l’enseigne reste inchangé.</p>
  </section>;
}
