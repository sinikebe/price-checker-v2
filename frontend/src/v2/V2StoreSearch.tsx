import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { SearchSelectionControls } from "./V2SearchSelectionContext";
import { discoverStoreSearch, searchStore, searchProblem, storeCandidate, type StoreSource, type StoreSearchResult } from "./v2-store-search";
import "./v2-store-search.css";

export default function V2StoreSearch({ query, selection }: { query: string; selection: SearchSelectionControls }) {
  const [sources, setSources] = useState<StoreSource[]>([]);
  const [sourceKey, setSourceKey] = useState("");
  const [detecting, setDetecting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ value: StoreSearchResult; term: string; key: string } | null>(null);
  const [excludedBrands, setExcludedBrands] = useState<string[]>([]);
  const active = useRef<AbortController | null>(null);
  const detection = useRef(0);
  const source = sources.find(item => item.key === sourceKey) ?? sources[0];
  async function detect() {
    const generation = ++detection.current;
    setDetecting(true);
    try { const found = await discoverStoreSearch(); if (generation === detection.current) setSources(found); }
    catch { if (generation === detection.current) setError("La détection de l’extension a échoué. Réessayez."); }
    finally { if (generation === detection.current) setDetecting(false); }
  }
  useEffect(() => {
    const lifetime = detection;
    void detect();
    return () => { ++lifetime.current; active.current?.abort(); };
  }, []);
  useEffect(() => { active.current?.abort(); }, [query, sourceKey]);
  async function search() {
    if (!source || active.current) return;
    const controller = new AbortController(); active.current = controller;
    const release = selection.beginCollection();
    setBusy(true); setError(""); setResult(null); setExcludedBrands([]);
    try {
      const value = await searchStore(source, query, controller.signal);
      if (!controller.signal.aborted) setResult({ value, term: query.trim(), key: source.key });
    } catch (reason) { if (active.current === controller) setError(searchProblem(reason)); }
    finally { if (active.current === controller) { active.current = null; setBusy(false); } release(); }
  }
  const current = result?.term === query.trim() && result?.key === source?.key ? result.value : null;
  const available = current?.items.filter(item => item.available) ?? [];
  const brands = [...new Set(available.map(item => item.brand || "Marque non renseignée"))].sort((a, b) => a.localeCompare(b, "fr"));
  const filtered = available.filter(item => !excludedBrands.includes(item.brand || "Marque non renseignée"));
  const allSelected = filtered.length > 0 && filtered.every(item => selection.selected(storeCandidate(item)));
  const modes: Record<string, string> = { drive: "Drive", delivery: "Livraison", in_store: "En magasin", session: "Mode du site" };
  return <section className="v2-store-search" aria-labelledby="v2-store-search-title">
    <h2 id="v2-store-search-title">Chercher dans les magasins</h2>
    <p>L’extension recherche le texte sur le site choisi. Cochez les références proposées pour composer votre groupe.</p>
    <p><Link to="/v2/parametres/magasins">Choisir mes magasins à proximité →</Link></p>
    {detecting ? <p role="status">Détection de l’extension…</p> : !sources.length ? <div className="v2-store-search-empty" role="status">
      <strong>Aucune extension compatible avec la recherche de produits n’est détectée dans cet onglet.</strong>
      <p>Ouvrez cette instance dans le navigateur où l’extension est installée et rechargez sa version prenant en charge la recherche par nom.</p>
      <Link to="/v2/parametres">Gérer les extensions →</Link>
    </div> : <div className="v2-store-search-actions">
      <label>Magasin / contexte de recherche<select value={source?.key ?? ""} disabled={busy} onChange={event => { setSourceKey(event.target.value); setError(""); }}>
        {sources.map(item => <option key={item.key} value={item.key}>{item.target.label}</option>)}
      </select></label>
      <button type="button" className="v2-button v2-button-primary" disabled={busy || selection.locked || query.trim().length < 2 || query.trim().length > 100}
        onClick={() => void search()}>{busy ? "Recherche en cours…" : "Chercher dans ce magasin"}</button>
      {busy && <button type="button" className="v2-button v2-button-secondary" onClick={() => active.current?.abort()}>Annuler</button>}
    </div>}
    <button type="button" className="v2-store-detect" disabled={busy || detecting} onClick={() => void detect()}>Détecter à nouveau l’extension</button>
    {error && <p role="alert">{error}</p>}
    {current && <>
      <p className="v2-store-context"><strong>{current.context.name}</strong> · {modes[current.context.channel]}
        {current.context.verified && <span> · Magasin identifié</span>}</p>
      {current.context.store_url && <a href={current.context.store_url} target="_blank" rel="noopener noreferrer">Voir le magasin sur le site ↗</a>}
      {!current.context.verified && <p role="note">{current.context.identification === "preparation_label"
        ? "Le site indique ce magasin préparateur, sans fournir son identifiant unique. Ces prix restent associés à ce contexte de livraison."
        : "Contexte de la session du site : le magasin précis n’a pas été confirmé. Ces prix ne sont attribués à aucun magasin dans Price Checker."}</p>}
      <p role="status">{available.length} référence{available.length > 1 ? "s" : ""} disponible{available.length > 1 ? "s" : ""} lue{available.length > 1 ? "s" : ""} pour « {result!.term} ».</p>
      {current.partial && <p role="note">Le site n’a fourni qu’une partie des résultats. Affinez la recherche ; cette liste n’est pas exhaustive.</p>}
      {current.skipped > 0 && <p>{current.skipped} résultat(s) écarté(s) : identification ou informations insuffisantes.</p>}
      {brands.length > 1 && <fieldset className="v2-store-brands"><legend>Marques</legend>{brands.map(brand => <label key={brand}>
        <input type="checkbox" checked={!excludedBrands.includes(brand)} onChange={event => setExcludedBrands(previous => event.target.checked ? previous.filter(value => value !== brand) : [...previous, brand])} />{brand}
      </label>)}</fieldset>}
      {filtered.length > 0 && <button type="button" className="v2-button v2-button-secondary" disabled={selection.locked || allSelected}
        onClick={() => selection.choose(filtered.map(storeCandidate), true, query)}>{allSelected ? "Ces références sont épinglées" : `Épingler les ${filtered.length} résultats affichés`}</button>}
      <ul className="v2-store-results">{filtered.map(item => <li key={item.ean}>
        <label><input type="checkbox" checked={selection.selected(storeCandidate(item))} disabled={selection.locked}
          onChange={event => selection.choose([storeCandidate(item)], event.target.checked, query)} />
          <span><strong>{item.name}</strong><small>{[item.brand, item.quantity || "Format non renseigné", `EAN ${item.ean}`].filter(Boolean).join(" · ")}</small></span></label>
        <div className="v2-store-price"><strong>{item.price === null ? "Prix non confirmé" : item.price.toLocaleString("fr-FR", { style: "currency", currency: "EUR" })}</strong>
          {item.unit_price_label && <small>{item.unit_price_label}</small>}
          <a href={item.url} target="_blank" rel="noopener noreferrer">Voir sur le site ↗</a></div>
      </li>)}</ul>
      {!!filtered.length && <p className="v2-store-help">Les références cochées restent épinglées lorsque vous changez de magasin. La recherche n’enregistre pas de relevés de prix.</p>}
    </>}
  </section>;
}
