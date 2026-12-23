import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { SearchSelectionControls } from "./V2SearchSelectionContext";
import { discoverStoreSearch, searchStore, resolveStoreProduct, searchProblem, storeCandidate, type StoreProduct, type StoreSource, type StoreSearchResult } from "./v2-store-search";
import "./v2-store-search.css";

const MAX_PRODUCT_RESOLUTIONS = 5;
/** Only this sheet is unusable: the batch goes on with the next one. */
const SHEET_PROBLEMS = ["missing_ean", "product_unavailable", "wrong_product", "invalid_result"];
/** The site, the store or the extension is at fault, not the sheet: the batch stops and asks for the same sheet on the next click.
 *  Any other reason stops it too, but is kept on the row: one sheet that never answers must not hold back the following ones. */
const SHARED_PROBLEMS = ["challenge", "wrong_store", "context_changed", "context_unconfirmed", "interaction_required", "unsupported_mode",
  "site_error", "store_unavailable", "busy", "cancelled"];

export default function V2StoreSearch({ query, selection, userId = null }: { query: string; selection: SearchSelectionControls; userId?: number | null }) {
  const [sources, setSources] = useState<StoreSource[]>([]);
  const [sourceKey, setSourceKey] = useState("");
  const [detecting, setDetecting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [result, setResult] = useState<{ value: StoreSearchResult; term: string; key: string } | null>(null);
  const [excludedBrands, setExcludedBrands] = useState<string[]>([]);
  const [failedItems, setFailedItems] = useState<Record<string, string>>({});
  const active = useRef<AbortController | null>(null);
  const detection = useRef(0);
  const used = useRef<{ control: HTMLElement; row: Element | null } | null>(null);
  const source = sources.find(item => item.key === sourceKey) ?? sources[0];
  const detect = useCallback(async () => {
    const generation = ++detection.current;
    setDetecting(true);
    try { const found = await discoverStoreSearch(userId); if (generation === detection.current) setSources(found); }
    catch { if (generation === detection.current) setError("La détection de l’extension a échoué. Réessayez."); }
    finally { if (generation === detection.current) setDetecting(false); }
  }, [userId]);
  useEffect(() => {
    const lifetime = detection;
    void detect();
    const changed = (event: StorageEvent) => { if (event.key === null || event.key === `v2:online-stores:${userId ?? "guest"}`) {
      // The store shown may have just been unticked: nothing can be asked of it until the choices are read again.
      active.current?.abort(); setSources([]); void detect();
    } };
    window.addEventListener("storage", changed);
    return () => { ++lifetime.current; active.current?.abort(); window.removeEventListener("storage", changed); };
  }, [detect, userId]);
  useEffect(() => { active.current?.abort(); }, [query, sourceKey]);
  useEffect(() => {
    if (busy || !used.current) return;
    const { control, row } = used.current; used.current = null;
    // Disabling the control during a check drops the keyboard focus: return it there, or to what replaced it on the row.
    if (document.activeElement !== document.body) return;
    [control, ...row?.querySelectorAll<HTMLElement>("input, button") ?? []].find(item => item.isConnected && !item.hasAttribute("disabled"))?.focus({ preventScroll: true });
  }, [busy]);
  async function search() {
    if (!source || active.current) return;
    const controller = new AbortController(); active.current = controller;
    const release = selection.beginCollection();
    setBusy(true); setError(""); setNotice(""); setResult(null); setExcludedBrands([]); setFailedItems({});
    try {
      const value = await searchStore(source, query, controller.signal);
      if (!controller.signal.aborted) setResult({ value, term: query.trim(), key: source.key });
    } catch (reason) { if (active.current === controller) setError(searchProblem(reason)); }
    finally { if (active.current === controller) { active.current = null; setBusy(false); } release(); }
  }
  async function choose(items: StoreProduct[], checked: boolean, retry = false) {
    if (!source || active.current) return;
    const immediate = items.filter(item => item.ean);
    if (immediate.length) selection.choose(immediate.map(storeCandidate), checked, query);
    const pending = checked ? items.filter(item => !item.ean && !item.ean_options && (retry || !failedItems[item.reference!])) : [];
    if (!pending.length) return;
    const controller = new AbortController(); active.current = controller;
    const control = document.activeElement as HTMLElement | null;
    used.current = control && { control, row: control.closest("li") };
    const release = selection.beginCollection(); setBusy(true); setError("");
    let failures = 0;
    try {
      for (const item of pending.slice(0, MAX_PRODUCT_RESOLUTIONS)) {
        if (controller.signal.aborted) return;
        setNotice(`Vérification de ${item.name}…`);
        let resolved: StoreProduct;
        try { resolved = await resolveStoreProduct(source, item, controller.signal, result!.value.context); }
        catch (reason) {
          if (controller.signal.aborted) return;
          const code = reason instanceof Error ? reason.message : "";
          if (!SHARED_PROBLEMS.includes(code)) setFailedItems(previous => ({ ...previous, [item.reference!]: searchProblem(reason) }));
          if (!SHEET_PROBLEMS.includes(code)) throw reason;
          failures++;
          continue;
        }
        if (controller.signal.aborted) return;
        setFailedItems(previous => { const next = { ...previous }; delete next[item.reference!]; return next; });
        setResult(previous => previous?.key === source.key ? { ...previous, value: { ...previous.value,
          items: previous.value.items.map(row => row.reference === item.reference ? resolved : row) } } : previous);
        if (resolved.ean) selection.choose([storeCandidate(resolved)], true, query);
      }
      const remaining = Math.max(0, pending.length - MAX_PRODUCT_RESOLUTIONS), verified = MAX_PRODUCT_RESOLUTIONS - failures;
      setNotice(remaining
        ? `${verified} fiche${verified > 1 ? "s vérifiées" : " vérifiée"}${failures ? `, ${failures} en échec` : ""}. ${remaining} restent à vérifier : cliquez à nouveau pour continuer. Les références déjà identifiées sont épinglées.`
        : "Vérification terminée. Les éventuels problèmes sont indiqués sur chaque fiche. Si plusieurs EAN sont proposés, choisissez les codes à épingler.");
    } catch (reason) {
      if (!controller.signal.aborted) setError(searchProblem(reason));
      setNotice("Vérification interrompue. Les références déjà épinglées sont conservées.");
    }
    finally {
      if (active.current === controller) {
        active.current = null; setBusy(false);
        if (controller.signal.aborted) setNotice("Vérification annulée. Les références déjà épinglées sont conservées.");
      }
      release();
    }
  }
  const current = result?.term === query.trim() && result?.key === source?.key ? result.value : null;
  const available = current?.items.filter(item => item.available) ?? [];
  const brands = [...new Set(available.map(item => item.brand || "Marque non renseignée"))].sort((a, b) => a.localeCompare(b, "fr"));
  const filtered = available.filter(item => !excludedBrands.includes(item.brand || "Marque non renseignée"));
  const pendingCount = filtered.filter(item => !item.ean && !item.ean_options && !failedItems[item.reference!]).length;
  const hasSelectable = pendingCount > 0 || filtered.some(item => item.ean && !selection.selected(storeCandidate(item)));
  const allSelected = filtered.length > 0 && filtered.every(item => item.ean ? selection.selected(storeCandidate(item)) :
    !!item.ean_options?.length && item.ean_options.every(ean => selection.selected(storeCandidate({ ...item, ean }))));
  const modes: Record<string, string> = { drive: "Drive", delivery: "Livraison", in_store: "En magasin", session: "Mode du site" };
  return <section className="v2-store-search" aria-labelledby="v2-store-search-title">
    <h2 id="v2-store-search-title">Chercher dans les magasins</h2>
    <p>L’extension recherche le texte sur le site choisi. Cochez les références proposées pour composer votre groupe.</p>
    <p><Link to="/v2/parametres/magasins">Choisir mes magasins à proximité →</Link></p>
    <p className="v2-store-help">Les magasins cochés compatibles apparaissent dans la liste. Une recherche peut activer ce magasin sur le site de l’enseigne.</p>
    {detecting ? <p role="status">Détection de l’extension…</p> : !sources.length ? <div className="v2-store-search-empty" role="status">
      <strong>Aucune extension compatible avec la recherche de produits n’est détectée dans cet onglet.</strong>
      <p>Ouvrez cette instance dans le navigateur où l’extension est installée et rechargez sa version prenant en charge la recherche par nom.</p>
      <Link to="/v2/parametres">Gérer les extensions →</Link>
    </div> : <div className="v2-store-search-actions">
      <label>Magasin / contexte de recherche<select value={source?.key ?? ""} disabled={busy} onChange={event => { setSourceKey(event.target.value); setError(""); setNotice(""); }}>
        {sources.map(item => <option key={item.key} value={item.key}>{item.target.label}</option>)}
      </select></label>
      <button type="button" className="v2-button v2-button-primary" disabled={busy || selection.locked || query.trim().length < 2 || query.trim().length > 100}
        onClick={() => void search()}>{busy ? "Recherche en cours…" : "Chercher dans ce magasin"}</button>
      {busy && <button type="button" className="v2-button v2-button-secondary" onClick={() => active.current?.abort()}>Annuler</button>}
    </div>}
    <button type="button" className="v2-store-detect" disabled={busy || detecting} onClick={() => void detect()}>Détecter à nouveau l’extension</button>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {current && <>
      <p className="v2-store-context"><strong>{current.context.name}</strong> · {current.context.catalogue_channels
        ? current.context.catalogue_channels.map(channel => modes[channel]).join(" / ") + " · Catalogue du magasin" : modes[current.context.channel]}
        {current.context.identification === "delivery_area" ? <span> · Destination de livraison</span> : current.context.verified && <span> · Magasin identifié</span>}</p>
      {current.context.store_url && <a href={current.context.store_url} target="_blank" rel="noopener noreferrer">Voir le magasin sur le site ↗</a>}
      {current.context.catalogue_channels && <p role="note">Prix du catalogue avant le choix du mode et du créneau de retrait ou de livraison. L’éligibilité de la livraison reste à confirmer lors de la commande.</p>}
      {!current.context.verified && <p role="note">{current.context.identification === "delivery_area"
        ? "Offres de livraison pour cette commune. Elles sont distinctes des offres Drive et ne sont attribuées à aucun magasin de retrait."
        : current.context.identification === "preparation_label"
        ? "Le site indique ce magasin préparateur, sans fournir son identifiant unique. Ces prix restent associés à ce contexte de livraison."
        : "Contexte de la session du site : le magasin précis n’a pas été confirmé. Ces prix ne sont attribués à aucun magasin dans Price Checker."}</p>}
      <p role="status">{available.length} référence{available.length > 1 ? "s" : ""} disponible{available.length > 1 ? "s" : ""} lue{available.length > 1 ? "s" : ""} pour « {result!.term} ».</p>
      {current.partial && <p role="note">Le site n’a fourni qu’une partie des résultats. Affinez la recherche ; cette liste n’est pas exhaustive.</p>}
      {current.skipped > 0 && <p>{current.skipped} résultat(s) écarté(s) : identification ou informations insuffisantes.</p>}
      {brands.length > 1 && <fieldset className="v2-store-brands" disabled={busy}><legend>Marques</legend>{brands.map(brand => <label key={brand}>
        <input type="checkbox" checked={!excludedBrands.includes(brand)} onChange={event => setExcludedBrands(previous => event.target.checked ? previous.filter(value => value !== brand) : [...previous, brand])} />{brand}
      </label>)}</fieldset>}
      {filtered.length > 0 && <button type="button" className="v2-button v2-button-secondary" disabled={selection.locked || busy || allSelected || !hasSelectable}
        onClick={() => void choose(filtered, true)}>{allSelected ? "Ces références sont épinglées" : pendingCount > MAX_PRODUCT_RESOLUTIONS
          ? `Épingler et vérifier ${MAX_PRODUCT_RESOLUTIONS} fiches maximum` : `Épingler les ${filtered.length} résultats affichés`}</button>}
      {pendingCount > MAX_PRODUCT_RESOLUTIONS && <p className="v2-store-help">Les références avec EAN sont épinglées directement. Les autres sont vérifiées par lots de {MAX_PRODUCT_RESOLUTIONS}, à chaque clic.</p>}
      <ul className="v2-store-results">{filtered.map(item => <li key={item.reference || item.ean}>
        <div><label>{!item.ean_options && <input type="checkbox" checked={!!item.ean && selection.selected(storeCandidate(item))} disabled={selection.locked || busy || !!failedItems[item.reference!]}
          onChange={event => void choose([item], event.target.checked)} />}
          <span><strong>{item.name}</strong><small>{[item.brand, item.quantity || "Format non renseigné", item.ean ? `EAN ${item.ean}` : `Référence ${item.reference} · ${item.ean_options ? "Plusieurs EAN" : "EAN à vérifier"}`].filter(Boolean).join(" · ")}</small></span></label>
          {failedItems[item.reference!] && <div><p>{failedItems[item.reference!]}</p>
            <button type="button" className="v2-store-detect" disabled={selection.locked || busy} onClick={() => void choose([item], true, true)}
              aria-label={`Réessayer la vérification de ${item.name}`}>Réessayer cette fiche</button></div>}
          {item.ean_options && <fieldset><legend>Plusieurs EAN sur cette fiche : choisissez les références à épingler</legend>
            {item.ean_options.map(ean => <label key={ean}><input type="checkbox" checked={selection.selected(storeCandidate({ ...item, ean }))} disabled={selection.locked || busy}
              onChange={event => selection.choose([storeCandidate({ ...item, ean })], event.target.checked, query)} />EAN {ean}</label>)}</fieldset>}
        </div>
        <div className="v2-store-price"><strong>{item.price === null ? "Prix non confirmé" : item.price.toLocaleString("fr-FR", { style: "currency", currency: "EUR" })}</strong>
          {item.unit_price_label && <small>{item.unit_price_label}</small>}
          <a href={item.url} target="_blank" rel="noopener noreferrer">Voir sur le site ↗</a></div>
      </li>)}</ul>
      {!!filtered.length && <p className="v2-store-help">Les références cochées restent épinglées lorsque vous changez de magasin. La recherche n’enregistre pas de relevés de prix.</p>}
    </>}
  </section>;
}
