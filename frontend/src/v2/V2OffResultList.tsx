import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import V2Info from "./V2Info";
import { OFF_PRODUCT_PAGE } from "./v2-off-browser";
import { groupOffResults } from "./v2-off-groups";
import type { OffSearchProduct } from "./v2-off-search";
import { fromOff, sameCandidate } from "./v2-search-selection";
import { SELECTION_MAX_BARCODES } from "./v2-basket-storage";
import type { SearchSelectionControls } from "./V2SearchSelectionContext";
import "./v2-off-results.css";

type Props = { products: OffSearchProduct[]; ours: Record<string, number>; busy: string | null;
  signedIn: boolean; contributing: boolean; onOpen: (code: string) => void;
  selection?: SearchSelectionControls; suggestedName?: string; selectionPending?: boolean };

export default function V2OffResultList({ products, ours, busy, signedIn, contributing, onOpen, selection, suggestedName = "", selectionPending = false }: Props) {
  const [grouped, setGrouped] = useState(true);
  const groups = useMemo(() => groupOffResults(products), [products]);
  const candidates = products.map(item => fromOff(item, ours[item.code]));
  const additions = candidates.filter((item, index) => !selection?.selected(item) && !candidates.slice(0, index).some(previous => sameCandidate(previous, item)));
  const pinnedOnPage = candidates.filter(item => selection?.selected(item)).length;
  const remaining = SELECTION_MAX_BARCODES - (selection?.items.length ?? 0);
  const selectionDisabled = selection?.locked || busy !== null || selectionPending;

  function row(item: OffSearchProduct, reason?: string | null) {
    const ourId = ours[item.code];
    const candidate = fromOff(item, ourId), checked = selection?.selected(candidate) ?? false;
    return <li key={item.code} className="v2-off-result-row" data-selected={checked}>
      {item.image ? <img src={item.image} alt="" loading="lazy" /> : <span className="v2-off-search-noimage" aria-hidden="true" />}
      <span className="v2-off-search-text"><strong>{item.name || "Sans nom"}</strong>
        {item.genericName && item.genericName !== item.name && <small>{item.genericName}</small>}
        <small>{[item.brand || "Marque non renseignée", item.quantity || "Conditionnement non renseigné", `EAN ${item.code}`].join(" · ")}</small>
      </span>
      <span className="v2-off-search-actions">
        {selection && <label className="v2-off-result-check"><input type="checkbox" checked={checked} disabled={selectionDisabled}
          aria-label={`Sélectionner ${item.name || item.code}, ${item.quantity || "format inconnu"}, EAN ${item.code}`}
          onChange={event => selection.choose([candidate], event.target.checked, suggestedName)} />{checked ? "Épinglé" : "Sélectionner"}</label>}
        {ourId ? <Link className="v2-button v2-button-secondary" to={"/v2/produits/" + ourId}>Voir la fiche</Link>
          : signedIn ? <button type="button" className="v2-button v2-button-secondary" disabled={busy !== null} onClick={() => onOpen(item.code)}>
            {busy === item.code ? "Ouverture…" : "Ouvrir ici"}</button> : null}
        {!ourId && contributing && <Link to={"/v2/produits/nouveau?ean=" + encodeURIComponent(item.code)}>Proposer</Link>}
        <a href={OFF_PRODUCT_PAGE + item.code} target="_blank" rel="noreferrer" aria-label={`${item.name || item.code}, ${item.quantity || "format inconnu"}, EAN ${item.code} chez Open Food Facts`}>OFF ↗</a>
      </span>
      {reason && <small className="v2-off-group-reason">Non regroupé · {reason}</small>}
    </li>;
  }

  return <>
    {selection && <div className="v2-off-bulk-selection">
      <div><strong>{pinnedOnPage} / {products.length} références épinglées sur cette page</strong>
        <small>Les articles sélectionnés sur les autres pages restent épinglés.</small></div>
      <div className="v2-off-bulk-actions">
        <button type="button" className="v2-button v2-button-secondary" disabled={selectionDisabled || !additions.length || additions.length > remaining}
          onClick={() => selection.choose(candidates, true, suggestedName)}>Épingler toute la page{additions.length ? ` (+${additions.length})` : ""}</button>
        <button type="button" className="v2-button v2-button-secondary" disabled={selectionDisabled || !pinnedOnPage}
          onClick={() => selection.choose(candidates, false)}>Retirer cette page</button>
      </div>
      {additions.length > remaining && !selection.locked && <p role="status">Cette page ajouterait {additions.length} références ; il reste {remaining} place{remaining > 1 ? "s" : ""}. Affinez les filtres ou cochez les références souhaitées.</p>}
      {selectionPending && <p>Appliquez les filtres ou relancez la recherche avant de sélectionner ces résultats.</p>}
    </div>}
    <div className="v2-off-group-tools">
      <label><input type="checkbox" checked={grouped} onChange={event => setGrouped(event.target.checked)} /> Regrouper les formats concordants</label>
      <span>{products.length} référence{products.length > 1 ? "s" : ""} · {grouped ? groups.length : products.length} carte{(grouped ? groups.length : products.length) > 1 ? "s" : ""} sur cette page</span>
    </div>
    <p className="v2-off-group-help">Chaque référence conserve son EAN et son conditionnement. <V2Info>
      Le nom (hors quantité confirmée), les marques, la dénomination, les ingrédients, la nutrition pour 100 g ou 100 ml,
      les labels et les allergènes doivent concorder. Une composition ou une nutrition incomplète empêche le regroupement.
      Il s’agit d’un rapprochement des données OFF, pas d’une fusion de fiches ni d’une garantie de recette identique.
      Seuls les résultats de cette page sont regroupés ; d’autres formats peuvent apparaître sur les pages suivantes.
    </V2Info></p>
    <ul className="v2-off-result-groups">
      {!grouped ? products.map(item => row(item)) : groups.map(group => group.products.length === 1 ? row(group.products[0], group.reason)
        : <li key={group.id} className="v2-off-result-group"><details>
          <summary>
            {group.products[0].image ? <img src={group.products[0].image} alt="" loading="lazy" /> : <span className="v2-off-search-noimage" aria-hidden="true" />}
            <span className="v2-off-group-heading"><small>{group.products[0].brand}</small><strong>{group.name}</strong>
              <span className="v2-off-format-chips">{group.formats.map(format => <span key={format}>{format}</span>)}</span>
            </span>
            <span className="v2-off-group-count">{group.formats.length} format{group.formats.length > 1 ? "s" : ""} · {group.products.length} références
              <small>Voir les références <span aria-hidden="true">⌄</span></small></span>
          </summary>
          <p className="v2-off-group-proof">Données OFF concordantes. Choisissez les références que vous souhaitez comparer.</p>
          {selection && <button type="button" className="v2-button v2-button-secondary v2-off-select-formats" disabled={selectionDisabled}
            onClick={() => selection.choose(group.products.map(item => fromOff(item, ours[item.code])),
              !group.products.every(item => selection.selected(fromOff(item, ours[item.code]))), suggestedName)}>
            {group.products.every(item => selection.selected(fromOff(item, ours[item.code]))) ? "Retirer les" : "Sélectionner les"} {group.products.length} références</button>}
          <ul className="v2-off-search-results">{group.products.map(item => row(item))}</ul>
        </details></li>)}
    </ul>
  </>;
}
