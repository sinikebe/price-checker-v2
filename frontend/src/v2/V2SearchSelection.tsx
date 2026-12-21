import { Link } from "react-router-dom";
import { useSearchSelection } from "./V2SearchSelectionContext";
import { candidateKey } from "./v2-search-selection";
import { useState } from "react";
import { useOnline } from "./useOnline";
import "./v2-search-selection.css";

export default function V2SearchSelection({ signedIn, onRestart }: { signedIn: boolean; onRestart: () => void }) {
  const selection = useSearchSelection();
  const online = useOnline();
  const [shown, setShown] = useState(20);
  const addedCount = selection.added ? selection.added.include.length + (selection.added.barcodes?.length ?? 0) : 0;
  return <section className="v2-search-selection" aria-labelledby="v2-search-selection-title">
    <div className="v2-search-selection-head"><div>
      <h2 id="v2-search-selection-title">Ma sélection <span>{selection.items.length} référence{selection.items.length > 1 ? "s" : ""}</span></h2>
      <p>Cochez les articles que vous considérez similaires. Ils restent épinglés quand vous changez la recherche ou les filtres.</p>
    </div><button type="button" className="v2-button v2-button-secondary" disabled={selection.busy} onClick={onRestart}>Recommencer la recherche</button></div>
    {!selection.items.length ? <p className="v2-search-selection-empty">Recherchez un article, puis choisissez les références à comparer dans une seule ligne du panier.</p> : <>
      <details open={selection.items.length <= 10} className="v2-search-pins-details"><summary>Voir les {selection.items.length} références épinglées</summary>
      <ul className="v2-search-pins" aria-label="Articles épinglés">{selection.items.slice(0, shown).map(item => <li key={candidateKey(item)}>
        {item.image && <img src={item.image} alt="" loading="lazy" />}
        <div><strong>{item.name || "Référence " + (item.code || item.productId)}</strong>
          <small>{[item.brand, item.quantity || "Format non renseigné", item.code && `EAN ${item.code}`].filter(Boolean).join(" · ")}</small></div>
        <button type="button" disabled={selection.locked} aria-label={`Retirer ${item.name || item.code}, ${item.quantity || "format inconnu"}, ${item.code || item.productId} de la sélection`}
          onClick={() => selection.choose([item], false)}>×</button>
      </li>)}</ul>
      {selection.items.length > shown && <button type="button" className="v2-button v2-button-secondary" onClick={() => setShown(value => value + 40)}>Voir davantage d’articles épinglés ({shown}/{selection.items.length})</button>}
      </details>
      <div className="v2-search-selection-final">
        <label>Nom du groupe dans le panier<input type="text" maxLength={100} value={selection.name} disabled={selection.locked}
          onChange={event => selection.rename(event.target.value)} placeholder="Ex. Mayonnaise" /></label>
        <button type="button" className="v2-button v2-button-primary" disabled={selection.locked || !online || !selection.name.trim()}
          onClick={() => { void selection.addToBasket(signedIn); }}>{selection.collecting ? "Chargement des résultats…" : selection.busy ? "Ajout en cours…" : selection.added ? "Ajouté au panier" : "Ajouter au panier"}</button>
      </div>
      <p className="v2-search-selection-help">Un groupe temporaire, propre à votre panier, contenant uniquement les références cochées.</p>
      {!online && <p role="status">L’ajout sera disponible une fois la connexion rétablie.</p>}
    </>}
    {selection.error && <p role="alert">{selection.error}</p>}
    {selection.added && <p className="v2-search-selection-success" role="status">« {selection.added.name} » ajouté : {addedCount} référence{addedCount > 1 ? "s" : ""} dans une seule ligne. <Link to="/v2/panier">Voir mon panier →</Link></p>}
  </section>;
}
