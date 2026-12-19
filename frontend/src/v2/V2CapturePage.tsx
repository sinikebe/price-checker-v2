import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import V2Info from "./V2Info";
import { Link, useLocation } from "react-router-dom";
import type { V2User } from "./v2-auth-api";
import { V2PageFrame } from "./V2SiteHeader";
import { emptyProduct, ProductApiError, productRequest, type Draft, type Product, type ProductData } from "./v2-products-api";
import { bookmarklets, type Bookmarklet } from "./v2-extension-files";
import { storeMatchesPath, storeRequest, type StoreCandidate, type StoreMatches } from "./v2-stores-api";
import { errorText } from "./v2-http";
import { GTIN_PATTERN } from "./v2-catalogue-search";
import { euros } from "./v2-basket-view";
import type { Channel } from "./v2-availability";
import { priceRequest, readingDay, SALES_CHANNELS } from "./v2-prices-api";
import "./v2-capture.css";

type CapturedStore = { name: string; city: string | null; postalCode: string | null;
  channel: Store["sales_channel"] | null };
type Payload = { v: 2; url: string; host: string; name: string | null; brand: string | null;
  ean: string | null; quantity: string | null; price: number | null; source: string | null;
  store: CapturedStore | null; capturedAt: string };
type Match = { kind: "product" | "draft"; id: number };
type Resolution = { status: "loading" | "product" | "draft" | "missing" | "no-ean" | "error";
  id?: number; product?: Product; draft?: Draft; message?: string };
type Store = { retailer: string; store_name: string; city: string; postal_code: string; sales_channel: Channel | "" };
type ProductFields = Pick<ProductData, "name" | "brand" | "package" | "quantity">;
type Submitted = { productId?: number; productDraftId?: number; createdProductDraft?: boolean; aliasProposed?: boolean };
type StoreSelection = { candidate: StoreCandidate; aliasName: string | null };
function capturedProductFields(payload: Payload | null): ProductFields {
  return { name: (payload?.name || "").slice(0, 160), brand: (payload?.brand || "").slice(0, 100),
    package: "", quantity: (payload?.quantity || "").slice(0, 80) };
}
const pendingKey = "v2:capture:pending";
const NOT_SAVED = "Le relevé n’a pas été enregistré.";
type Retailers = Bookmarklet["retailers"];
const fallbackStore: Store = { retailer: "", store_name: "", city: "", postal_code: "", sales_channel: "" };

function retailerFor(host: string, captureRetailers: Retailers) {
  return captureRetailers.find(item => host === item.domain || host.endsWith("." + item.domain))?.name || "";
}
function parsePayload(raw: string | null): Payload | null {
  if (!raw || raw.length > 5000) return null;
  try {
    const item: unknown = JSON.parse(raw);
    if (!item || typeof item !== "object") return null;
    const data = item as Record<string, unknown>;
    if (data.v !== 2 || typeof data.url !== "string" || typeof data.host !== "string") return null;
    const url = new URL(data.url);
    if (url.protocol !== "https:" || url.hostname !== data.host || url.username || url.password
      || url.search || url.hash || data.url.length > 600) return null;
    const optional = (name: string, max: number) => typeof data[name] === "string" && (data[name] as string).length <= max
      ? data[name] as string : null;
    const price = typeof data.price === "number" && Number.isFinite(data.price) && data.price > 0
      && data.price <= 99999999.99 ? data.price : null;
    const ean = optional("ean", 14);
    const rawStore = data.store && typeof data.store === "object" ? data.store as Record<string, unknown> : null;
    const storeText = (key: string, max: number) => rawStore && typeof rawStore[key] === "string"
      && (rawStore[key] as string).length <= max ? (rawStore[key] as string).trim() : null;
    const storeName = storeText("name", 300);
    const channel = rawStore?.channel;
    const capturedStore: CapturedStore | null = storeName ? { name: storeName,
      city: storeText("city", 200), postalCode: storeText("postalCode", 20),
      channel: channel === "drive" || channel === "delivery" || channel === "in_store" ? channel : null } : null;
    return { v: 2, url: data.url, host: data.host, name: optional("name", 180), brand: optional("brand", 100),
      ean: ean && GTIN_PATTERN.test(ean) ? ean : null,
      quantity: optional("quantity", 100), price, source: optional("source", 40),
      store: capturedStore, capturedAt: optional("capturedAt", 40) || "" };
  } catch { return null; }
}
function payloadFromLocation(hash: string): Payload | null {
  if (hash.startsWith("#p=")) {
    try { return parsePayload(decodeURIComponent(hash.slice(3))); } catch { return null; }
  }
  try { return parsePayload(sessionStorage.getItem(pendingKey)); } catch { return null; }
}
function storedStore(retailer: string): Store {
  if (!retailer) return fallbackStore;
  try {
    const raw = localStorage.getItem("v2:capture:store:" + retailer);
    if (raw) {
      const data = JSON.parse(raw) as Partial<Store>;
      if (data.retailer === retailer && typeof data.store_name === "string" && typeof data.city === "string"
        && typeof data.postal_code === "string" && data.sales_channel && data.sales_channel in SALES_CHANNELS)
        return { retailer, store_name: data.store_name, city: data.city, postal_code: data.postal_code,
          sales_channel: data.sales_channel };
    }
  } catch { /* Storage is optional. */ }
  return { ...fallbackStore, retailer };
}
function initialStore(payload: Payload | null, retailers: Retailers): Store {
  const retailer = retailerFor(payload?.host || "", retailers);
  const saved = storedStore(retailer);
  // A remembered channel is never evidence for the newly opened retailer page.
  if (!payload?.store) return { ...saved, sales_channel: "" };
  return { retailer, store_name: payload.store.name,
    city: payload.store.city || "",
    postal_code: payload.store.postalCode || "",
    sales_channel: payload.store.channel || "" };
}

async function findStoreMatches(input: Store): Promise<StoreMatches> {
  if (input.retailer.trim().length < 2 || input.store_name.trim().length < 2) {
    return { matches: [], exact_store_id: null };
  }
  return storeRequest<StoreMatches>(storeMatchesPath(input));
}

function Install({ tool }: { tool: Bookmarklet }) {
  const bookmarkletLabel = "Capturer ce prix v" + tool.version;
  const { script: bookmarkletSource, retailers: captureRetailers } = tool;
  const anchor = useRef<HTMLAnchorElement>(null);
  const [copied, setCopied] = useState(false);
  // Percent-encoding preserves source newlines and comments when Chrome saves the javascript: URL.
  const href = useMemo(() => "javascript:" + encodeURIComponent(bookmarkletSource.replace('"__V2_CAPTURE_URL__"',
    JSON.stringify(window.location.origin + "/v2/capture"))), [bookmarkletSource]);
  useEffect(() => { anchor.current?.setAttribute("href", href); }, [href]);
  async function copy() {
    try { await navigator.clipboard.writeText(href); setCopied(true); }
    catch { setCopied(false); }
  }
  return <section className="v2-workspace-card v2-capture">
      <h2>{bookmarkletLabel}</h2>
      <p>Glissez ce lien dans la barre des favoris, ou copiez-le et créez un favori dont l’adresse est le texte copié.</p>
      <p><a ref={anchor} href="#" className="v2-button v2-button-primary" onClick={event => event.preventDefault()}>{bookmarkletLabel}</a>
        <button type="button" className="v2-button v2-button-secondary" onClick={() => void copy()}>{copied ? "Copié" : "Copier le lien"}</button></p>
      <ol><li>Choisissez le magasin ou Drive sur le site de l’enseigne, puis ouvrez une fiche produit dont le prix est visible.</li>
        <li>Utilisez le favori « {bookmarkletLabel} ». Il lit uniquement la page ouverte et ne contacte pas l’enseigne.</li>
        <li>Dans Price Checker, vérifiez la référence, le conditionnement, le prix et le point de vente avant de proposer la fiche et son prix en une seule action si l’EAN est nouveau.</li></ol>
      <h3>Enseignes compatibles vérifiées</h3>
      <ul>{captureRetailers.filter(item => item.verifiedFixture).map(item => <li key={item.domain}>{item.name}</li>)}</ul>
      <p>Les enseignes de cette liste ont été vérifiées pour la capture de prix. Sur d’autres sites, certaines informations peuvent manquer.</p>
      <p>Le point de vente saisi est mémorisé dans ce navigateur pour les prochaines captures de la même enseigne. Aucun prix n’est publié sans validation.</p>
      <p><Link to="/v2/produits">Retour aux produits</Link></p>
    </section>;
}

function Review({ user, onLogout, retailers }: { retailers: Retailers; user: V2User | null; onLogout: () => Promise<void> }) {
  const location = useLocation();
  const payload = useMemo(() => payloadFromLocation(location.hash), [location.hash]);
  const [resolution, setResolution] = useState<Resolution>({ status: "loading" });
  const [store, setStore] = useState<Store>(() => initialStore(payload, retailers));
  const [storeMatches, setStoreMatches] = useState<StoreMatches | null>(null);
  const [matchQueryName, setMatchQueryName] = useState(() => initialStore(payload, retailers).store_name);
  const [storeSearch, setStoreSearch] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [selectedStore, setSelectedStore] = useState<StoreSelection | null>(null);
  const [createStore, setCreateStore] = useState(false);
  const [storeError, setStoreError] = useState("");
  const storeEditVersion = useRef(0);
  const [productFields, setProductFields] = useState<ProductFields>(() => capturedProductFields(payload));
  const [price, setPrice] = useState(payload?.price?.toFixed(2) || "");
  const [observedAt, setObservedAt] = useState(readingDay);
  const [note, setNote] = useState(payload && retailerFor(payload.host, retailers) ? "Page produit : " + payload.url : "");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState<Submitted | null>(null);
  useEffect(() => {
    if (!payload) { setResolution({ status: "no-ean" }); return; }
    try { sessionStorage.setItem(pendingKey, JSON.stringify(payload)); } catch { /* Fragment still works. */ }
    let active = true;
    const initial = initialStore(payload, retailers);
    setStore(initial); setSelectedStore(null); setCreateStore(false);
    setMatchQueryName(initial.store_name);
    setStoreMatches(null); setStoreError("");
    const storeVersion = ++storeEditVersion.current;
    if (initial.retailer && initial.store_name) {
      setStoreSearch("loading");
      findStoreMatches(initial).then(matches => {
        if (!active || storeEditVersion.current !== storeVersion) return;
        setStoreMatches(matches); setStoreSearch("done");
        const exact = matches.matches.find(item => item.id === matches.exact_store_id);
        // A remembered store is only a hint: do not silently attach a new
        // capture when the retailer page did not identify a selected store.
        if (exact && payload.store?.city && payload.store.postalCode) {
          setSelectedStore({ candidate: exact, aliasName: null });
          setStore(current => ({ ...current, store_name: exact.name,
            city: exact.city || "", postal_code: exact.postal_code || "" }));
        }
      }).catch(reason => {
        if (active && storeEditVersion.current === storeVersion) {
          setStoreSearch("error"); setStoreError(errorText(reason, "Recherche indisponible."));
        }
      });
    } else setStoreSearch("idle");
    setProductFields(capturedProductFields(payload));
    setPrice(payload.price?.toFixed(2) || "");
    setNote(retailerFor(payload.host, retailers) ? "Page produit : " + payload.url : "");
    setConfirmed(false); setSent(null); setError("");
    if (!payload.ean) { setResolution({ status: "no-ean" }); return () => { active = false; }; }
    setResolution({ status: "loading" });
    productRequest<Match>("/by-barcode/" + payload.ean).then(async match => {
      if (match.kind === "draft") {
        const draft = await productRequest<Draft>("/drafts/" + match.id);
        return { status: "draft", id: match.id, draft } as Resolution;
      }
      const product = await productRequest<Product>("/" + match.id);
      return { status: "product", id: match.id, product } as Resolution;
    }).then(next => { if (active) setResolution(next); }).catch(reason => {
      if (active) setResolution(reason instanceof ProductApiError && reason.status === 404
        ? { status: "missing" } : { status: "error", message: errorText(reason, "Recherche indisponible.") });
    });
    return () => { active = false; };
  }, [payload, retailers, user?.id]);
  function editStore(next: Store) {
    storeEditVersion.current += 1;
    setStore(next); setSelectedStore(null); setCreateStore(false);
    setStoreMatches(null); setStoreSearch("idle"); setStoreError("");
  }
  function chooseStore(candidate: StoreCandidate) {
    const aliasName = candidate.match === "near" ? matchQueryName : null;
    storeEditVersion.current += 1;
    setSelectedStore({ candidate, aliasName }); setCreateStore(false);
    setStore(current => ({ ...current, store_name: candidate.name,
      city: candidate.city || "", postal_code: candidate.postal_code || "",
      ...(candidate.online ? { sales_channel: "delivery" as const } : {}) }));
  }
  async function searchStores() {
    const version = ++storeEditVersion.current;
    setSelectedStore(null); setCreateStore(false);
    setMatchQueryName(store.store_name);
    setStoreSearch("loading"); setStoreError("");
    try {
      const matches = await findStoreMatches(store);
      if (storeEditVersion.current !== version) return;
      setStoreMatches(matches); setStoreSearch("done");
      const exact = matches.matches.find(item => item.id === matches.exact_store_id);
      if (exact) chooseStore(exact);
    } catch (reason) {
      if (storeEditVersion.current === version) {
        setStoreSearch("error"); setStoreError(errorText(reason, "Recherche indisponible."));
      }
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user || !payload?.ean || !confirmed || busyRef.current ||
      (resolution.status !== "product" && resolution.status !== "draft" && resolution.status !== "missing")) return;
    if (!selectedStore && !createStore) {
      setError("Choisissez un magasin existant ou confirmez la création d’un nouveau magasin.");
      return;
    }
    if (!store.sales_channel) {
      setError("Choisissez le canal du prix avant d’envoyer le relevé.");
      return;
    }
    busyRef.current = true;
    setBusy(true); setError("");
    try {
      const pricePayload = { ...store, price, observed_at: observedAt, note,
        captured_store_name: selectedStore?.aliasName || payload.store?.name || null,
        // An online platform has no address and sells for delivery only.
        ...(selectedStore?.candidate.online ? { online: true, city: "", postal_code: "", sales_channel: "delivery" } : {}),
        ...(selectedStore ? { store_id: selectedStore.candidate.id,
          propose_store_alias: Boolean(selectedStore.aliasName), alias_source: "retailer" } : {}) };
      let next: Submitted;
      if (resolution.status === "product" && resolution.id) {
        const result = await priceRequest<{ alias_proposal_id: number | null }>("/products/" + resolution.id + "/capture-drafts",
          NOT_SAVED, "POST", { ean: payload.ean, source_url: payload.url, price: pricePayload });
        next = { productId: resolution.id, aliasProposed: Boolean(result.alias_proposal_id) };
      } else {
        const retailer = retailerFor(payload.host, retailers);
        const productData: ProductData = { ...emptyProduct(), ...productFields, ean: payload.ean,
          retailer_links: retailer ? [{ retailer, url: payload.url, source: "capture" }] : [] };
        const result = await priceRequest<{ product_draft_id: number; created_product_draft: boolean;
          alias_proposal_id: number | null }>("/capture-drafts", NOT_SAVED, "POST", {
          ean: payload.ean, source_url: payload.url, price: pricePayload,
          ...(resolution.status === "draft" && resolution.id
            ? { product_draft_id: resolution.id } : { product_data: productData }) });
        next = { productDraftId: result.product_draft_id, createdProductDraft: result.created_product_draft,
          aliasProposed: Boolean(result.alias_proposal_id) };
      }
      try { localStorage.setItem("v2:capture:store:" + store.retailer, JSON.stringify(store)); } catch { /* Optional preference. */ }
      try { sessionStorage.removeItem(pendingKey); } catch { /* No-op. */ }
      window.history.replaceState(null, "", "/v2/capture");
      setSent(next);
    } catch (reason) { setError(errorText(reason, "Enregistrement impossible.")); }
    finally { busyRef.current = false; setBusy(false); }
  }
  const canContribute = resolution.status === "product" || resolution.status === "draft" || resolution.status === "missing";
  return <V2PageFrame user={user} onLogout={onLogout}>
    <div className="v2-workspace-heading"><div><span className="v2-section-kicker">CAPTURE DE PRIX <span className="v2-beta-tag">Bêta</span></span>
      <h1>Vérifier le relevé<span>.</span> <V2Info>Les informations relevées doivent être vérifiées. Aucun prix n’est publié automatiquement.</V2Info></h1></div></div>
    <section className="v2-workspace-card v2-capture">
      {sent ? <div role="status"><h2>{sent.productDraftId ? sent.createdProductDraft ? "Fiche et prix proposés" : "Prix joint au brouillon" : "Relevé proposé"}</h2>
        <p>{sent.productDraftId ? "La fiche reste privée jusqu’à validation. Son prix sera examiné séparément après publication de la fiche." : "Le prix restera privé jusqu’à validation."}</p>
        {sent.aliasProposed && <p>Le nom supplémentaire du magasin a été proposé. Sa validation est distincte de celles du produit et du prix.</p>}
        <p>{sent.productDraftId ? <Link to={"/v2/brouillons/" + sent.productDraftId}>Voir et compléter le brouillon</Link>
          : <Link to={"/v2/produits/" + sent.productId}>Voir le produit</Link>} · <Link to="/v2/capture/installer">Capturer une autre fiche</Link></p></div>
      : !payload ? <div role="alert"><p>Aucune capture lisible. Installez le favori de capture, puis utilisez-le sur une fiche produit.</p>
        <Link to="/v2/capture/installer">Installer le favori de capture</Link></div>
      : <>
        <h2>{payload.name || "Produit sans nom"}</h2>
        <p>{[payload.brand, payload.quantity, payload.ean && "EAN " + payload.ean].filter(Boolean).join(" · ") || "Identité à vérifier"}</p>
        <p>Prix proposé : <strong>{payload.price == null ? "non trouvé" : euros(payload.price)}</strong>
          {payload.source && <small> · {payload.source.startsWith("visible:") ? "prix affiché sur la page" : "montant indiqué dans les données de la page"}</small>}</p>
        {payload.price == null && <p>Le prix n’a pas pu être relevé. Vérifiez que le produit est disponible et qu’un magasin est sélectionné sur la fiche, puis relancez la capture.</p>}
        <p>Page consultée : <a href={payload.url} target="_blank" rel="noreferrer">{payload.host}</a>. Le prix dépend du magasin et du canal choisis sur cette page.</p>
        {resolution.status === "loading" && <p role="status">Recherche du produit…</p>}
        {resolution.status === "error" && <p role="alert">{resolution.message} Réessayez en rechargeant la page.</p>}
        {resolution.status === "no-ean" && <p role="alert">Aucun EAN vérifiable sur cette page. Recherchez le produit dans le <Link to="/v2/produits">catalogue</Link>, puis proposez son prix sur sa fiche.</p>}
        {resolution.status === "product" && resolution.product && <div className="v2-capture-match"><strong>Produit trouvé :</strong> <Link to={"/v2/produits/" + resolution.id}>{[resolution.product.data.brand, resolution.product.data.name, resolution.product.data.quantity].filter(Boolean).join(" · ")}</Link></div>}
        {resolution.status === "draft" && resolution.draft && <div className="v2-capture-match"><strong>Votre brouillon pour cet EAN :</strong> <Link to={"/v2/brouillons/" + resolution.id}>{[resolution.draft.data.brand, resolution.draft.data.name, resolution.draft.data.quantity].filter(Boolean).join(" · ") || payload.ean}</Link> <V2Info>Le prix peut y être joint maintenant ; il sera examiné séparément après la publication de la fiche.</V2Info></div>}
        {resolution.status === "missing" && <p>Ce produit n’est pas encore dans le catalogue. Cette action créera un brouillon privé avec l’EAN {payload.ean} et y joindra le prix en une seule soumission. Complétez la fiche avant sa validation si des informations manquent.</p>}
        {canContribute && (user ? <form onSubmit={event => void submit(event)}>
          <fieldset disabled={busy}>
            {resolution.status === "missing" && <div className="v2-price-fields"><h3>Fiche produit proposée <V2Info>Les champs manquants pourront être complétés dans le brouillon avant validation de la fiche.</V2Info></h3>
              <label>Nom<input maxLength={160} value={productFields.name} onChange={event => setProductFields({ ...productFields, name: event.target.value })} /></label>
              <label>Marque<input maxLength={100} value={productFields.brand} onChange={event => setProductFields({ ...productFields, brand: event.target.value })} /></label>
              <label>Conditionnement<input maxLength={160} value={productFields.package} onChange={event => setProductFields({ ...productFields, package: event.target.value })} placeholder="À compléter si connu" /></label>
              <label>Quantité<input maxLength={80} value={productFields.quantity} onChange={event => setProductFields({ ...productFields, quantity: event.target.value })} /></label>
            </div>}
            <p className="v2-info-line"><V2Info label="Vérifier le magasin" showLabel>Vérifiez le magasin réellement sélectionné sur la fiche. Son nom est prérempli quand la page permet de l’identifier ; un magasin voisin n’est jamais choisi à sa place.</V2Info></p>
            {payload.store ? <p>Magasin lu sur la page : <strong>{payload.store.name}</strong>{payload.store.city && ` · ${payload.store.city}`}{payload.store.postalCode && ` · ${payload.store.postalCode}`}</p>
              : <p>Aucun magasin sélectionné n’a été identifié dans la page. Saisissez-le avant le relevé.</p>}
            <div className="v2-capture-store-choice">
              {storeSearch === "loading" && <p role="status">Recherche des magasins…</p>}
              {storeError && <p role="alert">{storeError} Vous pouvez confirmer un nouveau magasin après vérification.</p>}
              {storeMatches && <>
                {storeMatches.matches.length ? <div><strong>{storeMatches.exact_store_id ? "Correspondance trouvée" : "Magasins proches proposés"}</strong>
                  <ul>{storeMatches.matches.map(candidate => <li key={candidate.id}>
                    <button type="button" className="v2-button v2-button-secondary" aria-pressed={selectedStore?.candidate.id === candidate.id}
                      onClick={() => chooseStore(candidate)}>{candidate.name}{candidate.city && ` · ${candidate.city}`}{candidate.postal_code && ` · ${candidate.postal_code}`}</button>
                    <small>{candidate.match === "exact" ? "Nom reconnu" : "Nom proche : choix à vérifier"}</small>
                  </li>)}</ul></div> : <p>Aucun magasin correspondant connu.</p>}
              </>}
              {selectedStore && <p>Magasin existant choisi : <strong>{selectedStore.candidate.name}</strong>.
                {selectedStore.aliasName && <> Le nom « {selectedStore.aliasName} » sera proposé comme nom supplémentaire ; un administrateur le validera séparément.</>}</p>}
              {createStore && <p>Nouveau magasin : vérifiez son nom, sa ville et son code postal avant l’envoi.</p>}
              {!selectedStore && !createStore && <button type="button" className="v2-button v2-button-secondary"
                disabled={storeSearch === "loading" || !store.retailer || !store.store_name}
                onClick={() => void searchStores()}>Rechercher un magasin existant</button>}
              <button type="button" className="v2-button v2-button-secondary" aria-pressed={createStore}
                onClick={() => { storeEditVersion.current += 1; setSelectedStore(null); setCreateStore(true);
                  if (selectedStore) setStore(initialStore(payload, retailers)); }}>Créer un nouveau magasin</button>
            </div>
            <div className="v2-price-fields">
              <label>Enseigne<input required readOnly={Boolean(selectedStore)} maxLength={200} value={store.retailer} onChange={event => editStore({ ...store, retailer: event.target.value })} /></label>
              <label>Point de vente ou service<input required readOnly={Boolean(selectedStore)} maxLength={300} value={store.store_name} onChange={event => editStore({ ...store, store_name: event.target.value })} /></label>
              <label>Ville ou zone desservie<input required={!selectedStore} readOnly={Boolean(selectedStore)} maxLength={200} value={store.city} onChange={event => editStore({ ...store, city: event.target.value })} /></label>
              <label>Code postal<input required={!selectedStore} readOnly={Boolean(selectedStore)} maxLength={20} value={store.postal_code} onChange={event => editStore({ ...store, postal_code: event.target.value })} /></label>
              <label>Canal<select required value={store.sales_channel} onChange={event => setStore({ ...store, sales_channel: event.target.value as Store["sales_channel"] })}>
                <option value="">Choisir le canal</option>
                {Object.entries(SALES_CHANNELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>{!payload.store?.channel && <small>La page n’a pas indiqué le canal. Choisissez celui du prix affiché.</small>}</label>
              <label>Prix du conditionnement, en €<input required type="number" min="0.01" max="99999999.99" step="0.01" inputMode="decimal" value={price} onChange={event => setPrice(event.target.value)} /></label>
              <label>Date du relevé<input required type="date" max={readingDay()} value={observedAt} onChange={event => setObservedAt(event.target.value)} /></label>
              <label>Précision facultative<input maxLength={1000} value={note} onChange={event => setNote(event.target.value)} />
                <small>Ce texte sera public après validation. Retirez l’URL si elle ne désigne pas une fiche publique.</small></label>
            </div>
            <label className="v2-capture-confirm"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
              J’ai vérifié l’EAN, les informations produit, le prix affiché et le point de vente sélectionné.</label>
          </fieldset>
          <button className="v2-button v2-button-primary" type="submit" disabled={busy || !confirmed}>{busy ? "Envoi…" : resolution.status === "missing" ? "Proposer la fiche et le prix" : resolution.status === "draft" ? "Joindre ce prix au brouillon" : "Proposer ce relevé"}</button>
          {error && <p role="alert" className="v2-price-error">{error}</p>}
        </form> : <p>Pour proposer ce relevé, <Link to="/v2/connexion?next=capture">connectez-vous</Link>. La capture reste dans cet onglet.</p>)}
      </>}
    </section>
  </V2PageFrame>;
}

export default function V2CapturePage({ mode, user, onLogout }: { mode: "install" | "review"; user: V2User | null; onLogout: () => Promise<void> }) {
  const [tools, setTools] = useState<Bookmarklet[] | null>(null);
  useEffect(() => {
    let live = true;
    if (user?.id) void bookmarklets().then(value => { if (live) setTools(value); })
      .catch(() => { if (live) setTools([]); });
    return () => { live = false; };
  }, [user?.id]);
  const retailers = useMemo(() => tools?.flatMap(tool => tool.retailers) ?? [], [tools]);
  if (user && !tools) return <p role="status">Chargement des outils de capture…</p>;
  if (mode === "review") return <Review user={user} onLogout={onLogout} retailers={retailers} />;
  return <V2PageFrame user={user} onLogout={onLogout}>
    <div className="v2-workspace-heading"><div><span className="v2-section-kicker">CAPTURE DE PRIX <span className="v2-beta-tag">Bêta</span></span>
      <h1>Installer le favori de capture<span>.</span></h1>
      <p>Relevez le prix d’une fiche que vous avez déjà ouverte dans le navigateur.</p></div></div>
    {!user ? <p>Connectez-vous pour télécharger le favori.</p> : tools?.length
      ? tools.map(tool => <Install key={tool.id} tool={tool} />)
      : <p>Aucun favori de capture disponible. L’administrateur peut en activer un dans les connecteurs.</p>}
  </V2PageFrame>;
}
