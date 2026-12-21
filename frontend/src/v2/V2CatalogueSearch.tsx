import { Fragment, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import V2BarcodeScanner from "./V2BarcodeScanner";
import { BarcodeIcon, SearchIcon } from "./V2SiteIcons";
import { useCatalogueSearch, type Suggest } from "./useCatalogueSearch";
import V2OffBarcodeResult from "./V2OffBarcodeResult";
import { resolveBarcodePath } from "./v2-barcode";
import {
  SEARCH_MAX_LENGTH, SEARCH_MIN_CHARS, isBarcode, sameBarcode, type SearchScope, type SearchableProduct,
} from "./v2-catalogue-search";
import { errorText } from "./v2-http";
import "./v2-catalogue-search.css";

const plural = (count: number, word: string) => `${count} ${word}${count > 1 ? "s" : ""}`;

/**
 * One search bar for names, brands and barcodes, with a scan icon. Results follow what is typed.
 * `children` (the filters) sit between the bar and the results. Submitting a text (Enter) calls
 * `onSubmitText` updates the local catalogue query. Store searches are explicitly launched separately.
 */
export default function V2CatalogueSearch<T extends SearchableProduct & { id: number }>({ value, onChange, scope, suggest, renderProduct, children, onSubmitText, retailerSearch = false }: {
  value: string; onChange: (value: string) => void; scope: SearchScope; suggest: Suggest<T>;
  renderProduct: (product: T) => ReactNode; children?: ReactNode; onSubmitText?: (text: string) => void;
  retailerSearch?: boolean;
}) {
  const navigate = useNavigate();
  const view = useCatalogueSearch(value, scope, suggest);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState("");
  const [unknown, setUnknown] = useState("");
  const code = isBarcode(value) ? value.trim() : "";

  async function open(barcode: string) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(""); setUnknown("");
    try { const path = await resolveBarcodePath(barcode); if (path) navigate(path); else setUnknown(barcode); }
    catch (reason) { setError(errorText(reason, "La recherche a échoué. Réessayez.")); }
    finally { busyRef.current = false; setBusy(false); }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (retailerSearch && value.trim().length >= SEARCH_MIN_CHARS) onSubmitText?.(value.trim());
    else if (code) void open(code);
    else if (value.trim().length >= SEARCH_MIN_CHARS) onSubmitText?.(value.trim());
  }
  function detected(scanned: string) {
    setScannerOpen(false); onChange(scanned);
    if (retailerSearch) onSubmitText?.(scanned);
    else void open(scanned);
  }

  const status = view.kind === "idle" ? (view.short ? `Saisissez au moins ${SEARCH_MIN_CHARS} caractères.` : "")
    : view.kind === "loading" ? "Recherche…"
    : view.kind === "list" ? (view.items.length ? plural(view.items.length, "produit") : "Aucun produit trouvé.")
    : view.kind === "many" ? `${plural(view.total, "produit")} correspondent. Précisez votre recherche pour les afficher.`
    : view.kind === "limited" ? `Trop de recherches. Nouvelle tentative automatique dans ${view.retryAfter} s.`
    : view.message;
  const known = view.kind === "list" && view.items.some(item => sameBarcode(item.data.ean ?? "", code));

  return <section className="v2-dynamic-search" aria-label="Recherche dans le catalogue">
    {retailerSearch && <label className="v2-identification-label" htmlFor="v2-dynamic-search-field">Que cherchez-vous ? <small>Nom, marque ou code-barres</small></label>}
    <form className="v2-dynamic-search-bar" role="search" onSubmit={submit}>
      {!retailerSearch && <label className="v2-site-sr-only" htmlFor="v2-dynamic-search-field">Rechercher un produit, une marque ou un code-barres</label>}
      <SearchIcon />
      <input id="v2-dynamic-search-field" type="search" value={value} maxLength={retailerSearch ? 100 : SEARCH_MAX_LENGTH} autoComplete="off"
        enterKeyHint="search" placeholder={retailerSearch ? "Ex. mayonnaise, skyr, 3017620422003" : "Nom, marque ou code-barres"} onChange={event => { onChange(event.target.value); setError(""); }} />
      <button type="button" className="v2-dynamic-search-scan" aria-label="Scanner un code-barres" title="Scanner un code-barres"
        disabled={busy} onClick={() => setScannerOpen(true)}><BarcodeIcon /></button>
    </form>
    {children}
    <p className="v2-dynamic-search-status" role={view.kind === "error" ? "alert" : "status"} aria-live="polite">{status}</p>
    {code && (!retailerSearch || known) && <button type="button" className="v2-button v2-button-secondary v2-dynamic-search-barcode" disabled={busy} onClick={() => void open(code)}>
      {busy ? "Recherche…" : known ? `Ouvrir la fiche du code-barres ${code} →` : `Chercher le code-barres ${code} →`}
    </button>}
    {error && <p role="alert">{error}</p>}
    {!retailerSearch && unknown && unknown === code && <V2OffBarcodeResult key={unknown} code={unknown} />}
    {view.kind === "list" && view.items.length > 0 && <div className="v2-workspace-list">
      {view.items.map(item => <Fragment key={item.id}>{renderProduct(item)}</Fragment>)}
    </div>}
    {scannerOpen && <V2BarcodeScanner onClose={() => setScannerOpen(false)} onDetected={detected} />}
  </section>;
}
