import { useCallback, useEffect, useRef, useState } from "react";
import V2Info from "./V2Info";
import { Link, useNavigate } from "react-router-dom";
import { useAppMode } from "./useAppMode";
import { barcodeProduct } from "./v2-barcode";
import V2OffResultList from "./V2OffResultList";
import { collectOffSelection, identification, mergeOffBrands, mergeOffCategories, searchOffCatalogue, type OffBrand, type OffBrandFilter, type OffCategory, type OffCategoryFilter, type OffSearchPage, type OffSelectionProgress } from "./v2-off-search";
import { fromOff } from "./v2-search-selection";
import { errorText } from "./v2-http";
import type { SearchSelectionControls } from "./V2SearchSelectionContext";

async function ourProducts(codes: string[], signal: AbortSignal): Promise<Record<string, number>> {
  if (!codes.length) return {};
  try {
    const response = await fetch("/api/v2/products/by-barcodes", {
      method: "POST", credentials: "same-origin", cache: "no-store", signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ codes: codes.slice(0, 20) }),
    });
    return response.ok ? (await response.json() as { matches?: Record<string, number> }).matches ?? {} : {};
  } catch { return {}; }
}

/** A new identification resets every brand to checked; editing text never calls OFF. */
export default function V2OffSearch({ query, submitted = "", selection }: { query: string; submitted?: string; selection?: SearchSelectionControls }) {
  const terms = identification(query);
  return <OffResults key={terms} terms={terms} auto={terms === identification(submitted)} selection={selection} />;
}

function OffResults({ terms, auto, selection }: { terms: string; auto: boolean; selection?: SearchSelectionControls }) {
  const navigate = useNavigate();
  const { mode, canSwitch: signedIn } = useAppMode();
  const [found, setFound] = useState<OffSearchPage | null>(null);
  const [ours, setOurs] = useState<Record<string, number>>({});
  const [brands, setBrands] = useState<OffBrand[]>([]);
  const [moreBrands, setMoreBrands] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [other, setOther] = useState(true);
  const [changed, setChanged] = useState(false);
  const [applied, setApplied] = useState<OffBrandFilter | undefined>();
  const [categories, setCategories] = useState<OffCategory[]>([]);
  const [category, setCategory] = useState<OffCategoryFilter | undefined>();
  const [categorySelected, setCategorySelected] = useState<string[]>([]);
  const [categoryOther, setCategoryOther] = useState(true);
  const [categoryChanged, setCategoryChanged] = useState(false);
  const [moreCategories, setMoreCategories] = useState(false);
  const [progress, setProgress] = useState<OffSelectionProgress | null>(null);
  const [selectionNotice, setSelectionNotice] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const opening = useRef(false);

  const load = useCallback(async (page = 1, filter?: OffBrandFilter, categoryFilter?: OffCategoryFilter) => {
    active.current?.abort();
    const controller = new AbortController(); active.current = controller;
    setBusy("search"); setError(""); setSelectionNotice("");
    try {
      const result = await searchOffCatalogue({ query: terms, page, brands: filter, categories: categoryFilter }, controller.signal);
      const matches = await ourProducts(result.products.map(item => item.code), controller.signal);
      if (controller.signal.aborted) return;
      setFound(result); setOurs(matches); setApplied(filter); setChanged(false);
      setCategory(categoryFilter); setCategoryChanged(false);
      // These choices all belong to the identification. Keep them available when a narrower category
      // or a brand has no matches, and enrich them with the categories seen on subsequent pages.
      setCategories(previous => mergeOffCategories(previous, result.categories));
      setCategorySelected(previous => [...new Set([...previous, ...result.categories.filter(item => !categoryFilter
        || item.keys.some(key => categoryFilter.selected.includes(key))
        || categoryFilter.other && item.keys.every(key => !categoryFilter.known.includes(key))).map(item => item.id)])]);
      setMoreCategories(previous => previous || result.moreCategories);
      if (!filter && page === 1) {
        setBrands(result.brands); setMoreBrands(result.moreBrands);
        setSelected(result.brands.map(item => item.id)); setOther(true);
      } else if (!filter) {
        setBrands(previous => mergeOffBrands(previous, result.brands));
        setSelected(previous => [...new Set([...previous, ...result.brands.map(item => item.id)])]);
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(errorText(reason, "Recherche indisponible. Réessayez."));
    } finally { if (!controller.signal.aborted) { setBusy(null); active.current = null; } }
  }, [terms]);

  useEffect(() => {
    if (auto && terms.length >= 2) void load();
    return () => { active.current?.abort(); };
  }, [auto, terms, load]);

  function filter(): OffBrandFilter {
    return { known: brands.flatMap(item => item.keys), selected: brands.filter(item => selected.includes(item.id)).flatMap(item => item.keys), other };
  }
  function categoryFilter(): OffCategoryFilter {
    return { known: categories.flatMap(item => item.keys), selected: categories.filter(item => categorySelected.includes(item.id)).flatMap(item => item.keys), other: categoryOther };
  }
  async function selectAll() {
    if (!selection || selection.locked || busy || changed || categoryChanged || error) return;
    const controller = new AbortController(); active.current = controller;
    const finish = selection.beginCollection();
    setBusy("selection"); setError(""); setSelectionNotice(""); setProgress({ read: 0, total: found?.total ?? 0 });
    try {
      const result = await collectOffSelection({ query: terms, brands: applied, categories: category }, controller.signal, setProgress);
      controller.signal.throwIfAborted();
      selection.choose(result.products.map(item => fromOff(item, ours[item.code])), true, terms);
      setSelectionNotice(`${result.products.length} références valides chargées sur toutes les pages.${result.skipped ? ` ${result.skipped} résultat${result.skipped > 1 ? "s" : ""} sans code-barres valide écarté${result.skipped > 1 ? "s" : ""}.` : ""}`);
    } catch (reason) {
      if (controller.signal.aborted) setSelectionNotice("Sélection annulée. Les articles déjà épinglés sont conservés.");
      else setError(errorText(reason, "Sélection impossible. Les articles déjà épinglés sont conservés."));
    } finally { finish(); if (active.current === controller) { active.current = null; setBusy(null); setProgress(null); } }
  }
  async function more() {
    const controller = new AbortController(); active.current = controller;
    setBusy("brands"); setError("");
    try {
      const result = await searchOffCatalogue({ query: terms, categories: category, discoverAfter: brands.flatMap(item => item.keys) }, controller.signal);
      if (controller.signal.aborted) return;
      const next = mergeOffBrands(brands, result.brands);
      if (other) setSelected(previous => [...new Set([...previous, ...next.filter(item => !brands.some(old => old.id === item.id)).map(item => item.id)])]);
      setBrands(next); setMoreBrands(result.moreBrands && next.flatMap(item => item.keys).length > brands.flatMap(item => item.keys).length);
      if (applied) setChanged(true);
    } catch (reason) {
      if (!controller.signal.aborted) setError(errorText(reason, "Les autres marques n’ont pas pu être chargées."));
    } finally { if (!controller.signal.aborted) { setBusy(null); active.current = null; } }
  }
  async function open(code: string) {
    if (opening.current) return;
    opening.current = true; setBusy(code); setError("");
    try { navigate("/v2/produits/" + (await barcodeProduct(code)).id); }
    catch (reason) { setError(errorText(reason, "Ouverture impossible.")); }
    finally { opening.current = false; setBusy(null); }
  }
  function chooseAll(value: boolean) { setSelected(value ? brands.map(item => item.id) : []); setOther(value); setChanged(true); }

  return <section className="v2-off-search-catalogue" aria-labelledby="v2-off-search-heading" aria-busy={busy === "search"}>
    <div className="v2-off-search-catalogue-head">
      <div><h2 id="v2-off-search-heading">Produits vendus en France</h2><p className="v2-off-search-origin">Catalogue Open Food Facts <V2Info>La recherche est envoyée à Open Food Facts à votre demande, jamais pendant la saisie.
        Les fiches restent chez OFF. « Ouvrir ici » enregistre uniquement le code-barres dans Price Checker.</V2Info></p></div>
      <button type="button" className="v2-button v2-button-secondary" disabled={terms.length < 2 || busy !== null} onClick={() => { void load(1, undefined, categoryChanged ? categoryFilter() : category); }}>
        {busy === "search" ? "Recherche…" : `Rechercher « ${terms.slice(0, 40)} »`}</button>
    </div>
    {!found && !busy && !error && <p>Validez l’identification pour afficher les produits et les marques correspondantes.</p>}
    {found && <>
      <fieldset className="v2-off-categories" disabled={busy !== null}>
        <legend>Catégories OFF</legend>
        <div className="v2-off-brand-tools">
          <button type="button" onClick={() => { setCategorySelected(categories.map(item => item.id)); setCategoryOther(true); setCategoryChanged(true); }}>Tout cocher</button>
          <button type="button" onClick={() => { setCategorySelected([]); setCategoryOther(false); setCategoryChanged(true); }}>Tout décocher</button>
          <span>{categorySelected.length}/{categories.length} catégories affichées cochées</span>
        </div>
        <div className="v2-off-category-options v2-off-brand-options">{categories.map(item => <label key={item.id}>
          <input type="checkbox" checked={categorySelected.includes(item.id)} onChange={event => {
            setCategorySelected(previous => event.target.checked ? [...previous, item.id] : previous.filter(id => id !== item.id)); setCategoryChanged(true);
          }} /><span>{item.name}</span>
        </label>)}</div>
        <label className="v2-off-category-other"><input type="checkbox" checked={categoryOther} onChange={event => { setCategoryOther(event.target.checked); setCategoryChanged(true); }} />
          Inclure les autres catégories et les produits sans catégorie renseignée</label>
        <p>Un produit doit appartenir à au moins une catégorie cochée. Une catégorie générale inclut ses sous-catégories.</p>
        <button type="button" className="v2-button v2-button-secondary" disabled={!categoryChanged} onClick={() => { void load(1, undefined, categoryFilter()); }}>Appliquer les catégories</button>
        {categoryChanged && <small className="v2-off-pending">Appliquez les catégories pour actualiser les résultats et recocher les marques présentes. Vos articles épinglés sont conservés.</small>}
        {moreCategories && <small>Catégories proposées par OFF et présentes dans les résultats consultés. D’autres peuvent apparaître en affinant la recherche ou en changeant de page.</small>}
        {!categories.length && <small>Aucune catégorie renseignée dans les résultats reçus.</small>}
      </fieldset>
      {(brands.length > 0 || found.total > 0) && <fieldset className="v2-off-brands" disabled={busy !== null}>
        <legend>Marques</legend>
        <div className="v2-off-brand-tools">
          <button type="button" onClick={() => chooseAll(true)}>Tout cocher</button>
          <button type="button" onClick={() => chooseAll(false)}>Tout décocher</button>
          <span>{selected.length}/{brands.length} marques affichées cochées</span>
        </div>
        <div className="v2-off-brand-options">{brands.map(brand => <label key={brand.id}>
          <input type="checkbox" checked={selected.includes(brand.id)} onChange={event => {
            setSelected(previous => event.target.checked ? [...previous, brand.id] : previous.filter(id => id !== brand.id)); setChanged(true);
          }} /><span>{brand.name}</span>
        </label>)}</div>
        <label className="v2-off-brand-other"><input type="checkbox" checked={other} onChange={event => { setOther(event.target.checked); setChanged(true); }} />
          Inclure les autres marques et les produits sans marque renseignée</label>
        {moreBrands && <p><button type="button" onClick={() => { void more(); }}>Afficher d’autres marques</button>
          <small> OFF fournit les marques par lots ; les autres restent incluses tant que cette option est cochée.</small></p>}
        <button type="button" className="v2-button v2-button-secondary" disabled={!changed || categoryChanged} onClick={() => { void load(1, filter(), category); }}>Appliquer les marques</button>
        {changed && <small className="v2-off-pending">La sélection a changé. Appliquez-la pour mettre à jour les résultats.</small>}
      </fieldset>}
      <p role="status">{busy === "search" ? "Recherche en cours…" : `${found.exact ? "" : "Au moins "}${found.total} produit${found.total > 1 ? "s" : ""} correspondant${found.total > 1 ? "s" : ""}.`}</p>
      {found.total === 0 && <p>{category && !category.other && !category.selected.length ? "Aucune catégorie cochée. Cochez une catégorie ou utilisez « Tout cocher »."
        : applied && !applied.other && !applied.selected.length ? "Aucune marque cochée. Cochez une marque ou utilisez « Tout cocher »." : "Aucun produit vendu en France ne correspond à cette recherche."}</p>}
      {selection && found.total > 0 && <div className="v2-off-all-selection">
        <button type="button" className="v2-button v2-button-primary" disabled={selection.locked || busy !== null || changed || categoryChanged || Boolean(error)}
          onClick={() => { void selectAll(); }}>Sélectionner tous les résultats filtrés ({found.total})</button>
        <small>Toutes les pages · les références déjà épinglées restent dans votre sélection.</small>
        {progress && <div role="status">Chargement : {progress.read} / {progress.total}
          <button type="button" className="v2-button v2-button-secondary" onClick={() => active.current?.abort()}>Annuler la sélection</button></div>}
        {selectionNotice && <p role="status">{selectionNotice}</p>}
      </div>}
      {found.products.length > 0 && <V2OffResultList products={found.products} ours={ours} busy={busy} signedIn={signedIn}
        contributing={mode === "contribute"} onOpen={code => { void open(code); }} selection={selection} suggestedName={terms} selectionPending={changed || categoryChanged || Boolean(error)} />}
      {found.pages > 1 && <nav className="v2-catalogue-pagination" aria-label="Pages des résultats Open Food Facts">
        <button type="button" disabled={busy !== null || changed || categoryChanged || found.page <= 1} onClick={() => { void load(found.page - 1, applied, category); }}>← Précédent</button>
        <span>Page {found.page} sur {found.pages}</span>
        <button type="button" disabled={busy !== null || changed || categoryChanged || found.page >= found.pages} onClick={() => { void load(found.page + 1, applied, category); }}>Suivant →</button>
      </nav>}
      {found.products.length > 0 && !signedIn && <p><Link to="/v2/connexion?next=recherche">Connectez-vous</Link> pour noter un prix. Vous pouvez déjà sélectionner les références et les ajouter à votre panier.</p>}
      <p className="v2-catalogue-source">Données Open Food Facts (ODbL).</p>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
