import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  EMPTY_SHOPPING_STORES, SHOPPING_STORES_CHANGED, STORE_RADII, distanceLabel, readShoppingStores,
  sameLocation, shoppingStoresKey, storeGroups, writeShoppingStores, type NearbyStore, type ShoppingAddress, type ShoppingStores,
} from "./v2-nearby-stores";
import { findNearbyStores, locateShoppingAddress } from "./v2-nearby-stores-api";
import V2OnlineStoresSettings from "./V2OnlineStoresSettings";
import { readOnlineStores } from "./v2-store-locator";
import "./v2-shopping-stores.css";

/** Local, per-account preferences (a separate visitor space when signed out). No background lookup. */
export default function V2ShoppingStoresSettings({ userId }: { userId: number | null }) {
  const [initial] = useState(() => {
    try { return { value: readShoppingStores(localStorage, userId), error: "" }; }
    catch { return { value: { ...EMPTY_SHOPPING_STORES }, error: "Les préférences locales sont illisibles ou le stockage est indisponible. Vos prochains choix ne seront conservés que si l’enregistrement réussit." }; }
  });
  const [preferences, setPreferences] = useState(initial.value);
  const current = useRef(preferences);
  const [addressText, setAddressText] = useState(() => {
    try { return readOnlineStores(localStorage, userId).query || preferences.address?.label || ""; }
    catch { return preferences.address?.label || ""; }
  });
  const [addresses, setAddresses] = useState<ShoppingAddress[]>([]);
  const [query, setQuery] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [busy, setBusy] = useState<"address" | "stores" | null>(null);
  const [error, setError] = useState("");
  const [storageError, setStorageError] = useState(initial.error);
  const [notice, setNotice] = useState("");
  const active = useRef<AbortController | null>(null);

  function save(next: ShoppingStores) {
    try {
      const clean = writeShoppingStores(localStorage, userId, next);
      current.current = clean; setPreferences(clean); setStorageError("");
      window.dispatchEvent(new CustomEvent(SHOPPING_STORES_CHANGED));
      return true;
    } catch { setStorageError("Enregistrement impossible dans ce navigateur. Ce changement n’a pas été conservé."); return false; }
  }
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key !== shoppingStoresKey(userId) && event.key !== null) return;
      active.current?.abort(); active.current = null; setBusy(null); setAddresses([]);
      try {
        const next = readShoppingStores(localStorage, userId);
        current.current = next; setPreferences(next); setAddressText(next.address?.label ?? ""); setStorageError("");
        setNotice("Préférences actualisées depuis un autre onglet.");
      } catch { setStorageError("Impossible de relire les préférences locales."); }
    };
    window.addEventListener("storage", changed);
    return () => { window.removeEventListener("storage", changed); active.current?.abort(); };
  }, [userId]);

  function cancel() { active.current?.abort(); active.current = null; setBusy(null); }
  function begin(kind: "address" | "stores") {
    cancel(); const controller = new AbortController(); active.current = controller;
    setBusy(kind); setError(""); setNotice(""); return controller;
  }
  async function locate() {
    const controller = begin("address"); setAddresses([]);
    try {
      const found = await locateShoppingAddress(addressText, controller.signal);
      if (controller.signal.aborted) return;
      setAddresses(found);
      if (!found.length) setError("Aucune adresse trouvée en France. Précisez le numéro, la rue et la commune.");
    } catch {
      if (!controller.signal.aborted) setError("La recherche d’adresse est indisponible. Réessayez plus tard ; vos choix précédents sont conservés.");
    } finally { if (active.current === controller) { active.current = null; setBusy(null); } }
  }
  async function lookup(address = current.current.address) {
    if (!address) return;
    const radiusKm = current.current.radiusKm;
    const controller = begin("stores");
    try {
      const found = await findNearbyStores(address, radiusKm, controller.signal);
      if (controller.signal.aborted || !current.current.address || !sameLocation(address, current.current.address)) return;
      if (save({ ...current.current, area: { center: { lat: address.lat, lon: address.lon }, radiusKm, fetchedAt: new Date().toISOString(), ...found } }))
        setNotice(`${found.stores.length} magasins repérés. Cochez ceux que vous souhaitez conserver.`);
    } catch {
      if (!controller.signal.aborted) setError("La recherche des magasins est indisponible. Les magasins déjà sélectionnés restent disponibles ; vous pourrez réessayer plus tard.");
    } finally { if (active.current === controller) { active.current = null; setBusy(null); } }
  }
  function chooseAddress(address: ShoppingAddress) {
    cancel();
    if (!save({ ...current.current, address, area: null })) return;
    setAddressText(address.label); setAddresses([]);
  }
  function chooseStores(stores: NearbyStore[], checked: boolean) {
    const selected = new Map(current.current.selected.map(store => [store.id, store]));
    for (const store of stores) { if (checked) selected.set(store.id, store); else selected.delete(store.id); }
    if (selected.size > 200) { setError("Vous pouvez conserver jusqu’à 200 magasins."); return; }
    if (save({ ...current.current, selected: [...selected.values()] })) setNotice("Sélection enregistrée sur cet appareil.");
  }

  const groups = storeGroups(preferences, query, selectedOnly);
  const area = preferences.area;
  const needsSearch = preferences.address && (!area || area.radiusKm < preferences.radiusKm);
  const count = preferences.selected.length;
  return <section className="v2-settings-card v2-shopping-stores" aria-labelledby="v2-shopping-stores-title">
    <div className="v2-shopping-stores-heading"><div>
      <h2 id="v2-shopping-stores-title">Mes magasins</h2>
      <p>Choisissez vos magasins par enseigne, du plus proche au plus éloigné.</p>
    </div></div>
    <p className="v2-settings-note">Votre adresse et vos choix sont enregistrés uniquement dans ce navigateur{userId ? ", pour ce compte" : ", dans l’espace visiteur"}.</p>
    <form className="v2-shopping-address" onSubmit={event => event.preventDefault()}>
      <label htmlFor="v2-shopping-address-input">Adresse de départ en France
        <input id="v2-shopping-address-input" type="text" autoComplete="street-address" minLength={5} maxLength={200} required
          placeholder="Numéro, rue, code postal, commune" value={addressText} onChange={event => {
            if (busy === "address") cancel(); setAddresses([]); setAddressText(event.target.value); setError("");
          }} /></label>
    </form>
    <div className="v2-shopping-stores-tools"><label>Distance maximale<select value={preferences.radiusKm} disabled={!!busy} onChange={event => {
      save({ ...current.current, radiusKm: Number(event.target.value) }); setNotice("");
    }}>{STORE_RADII.map(radius => <option key={radius} value={radius}>{radius} km</option>)}</select></label></div>
    <V2OnlineStoresSettings userId={userId} address={addressText} radius={preferences.radiusKm} onAddress={setAddressText} />
    <details className="v2-shopping-directory"><summary>Annuaire de proximité · disponibilité en ligne non vérifiée</summary>
    <p className="v2-settings-note">Cet annuaire géographique sert à repérer les autres enseignes. Pour les magasins proposés en ligne, utilisez la recherche officielle ci-dessus.</p>
    <button type="button" className="v2-button v2-button-secondary" disabled={!!busy || addressText.trim().length < 5} onClick={() => void locate()}>
      {busy === "address" ? "Localisation…" : "Localiser l’adresse pour l’annuaire"}</button>
    <p className="v2-settings-note">À votre demande, l’adresse est envoyée au service IGN pour la localiser, puis les coordonnées à OpenStreetMap France pour repérer les magasins. Rien n’est envoyé au compte Price Checker.</p>
    {!!addresses.length && <fieldset className="v2-shopping-address-choices"><legend>Confirmez votre point de départ</legend>
      {addresses.map(address => <button type="button" className="v2-shopping-address-choice" key={`${address.label}:${address.lat}:${address.lon}`}
        onClick={() => chooseAddress(address)}><strong>{address.label}</strong><span>Utiliser cette adresse pour l’annuaire →</span></button>)}
    </fieldset>}
    {preferences.address && <div className="v2-shopping-address-saved">
      <div><strong>Départ : {preferences.address.label}</strong>
        {preferences.address.precision !== "housenumber" && <small>Position approximative : {preferences.address.precision === "municipality" ? "centre de la commune" : "rue ou lieu-dit"}. Précisez un numéro pour affiner les distances.</small>}</div>
      <button type="button" className="v2-shopping-text-button" onClick={() => {
        cancel(); if (save({ ...current.current, address: null, area: null })) { setAddressText(""); setAddresses([]); setNotice("Adresse effacée. Vos magasins sélectionnés sont conservés."); }
      }}>Effacer l’adresse</button>
    </div>}
    <div className="v2-shopping-stores-tools">
      <button type="button" className="v2-button v2-button-primary" disabled={!!busy || !preferences.address} onClick={() => void lookup()}>
        {busy === "stores" ? "Recherche des magasins…" : "Rechercher les magasins"}</button>
      {busy && <button type="button" className="v2-button v2-button-secondary" onClick={cancel}>Annuler</button>}
    </div>
    {needsSearch && !busy && <p className="v2-shopping-stores-info">{area
      ? `Les résultats chargés couvrent ${area.radiusKm} km. Lancez une recherche pour couvrir le nouveau rayon de ${preferences.radiusKm} km.`
      : "Lancez une recherche pour découvrir les magasins autour de cette adresse."}</p>}
    {notice && <p role="status" className="v2-schedule-success">{notice}</p>}
    {error && <p role="alert" className="v2-schedule-error">{error}</p>}
    {storageError && <p role="alert" className="v2-schedule-error">{storageError}</p>}
    {(area || count > 0) && <>
      <div className="v2-shopping-stores-filters">
        <label>Chercher une enseigne ou un magasin<input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Enseigne, magasin, commune…" /></label>
        <label className="v2-shopping-stores-selected"><input type="checkbox" checked={selectedOnly} onChange={event => setSelectedOnly(event.target.checked)} />Mes magasins uniquement</label>
      </div>
      <p className="v2-settings-note">Distances à vol d’oiseau, pas des distances de trajet. Les magasins sélectionnés restent visibles hors du rayon.</p>
      {area?.partial && <p role="note">La liste reçue est partielle. Réduisez le rayon pour affiner les résultats.</p>}
      {!groups.length && <p role="status">Aucun magasin ne correspond à ces critères. Modifiez le filtre ou élargissez le rayon.</p>}
      <div className="v2-shopping-retailers">{groups.map(group => {
        const chosen = group.rows.filter(row => row.selected).length;
        const inside = group.rows.filter(row => !row.outside);
        const allInside = inside.length > 0 && inside.every(row => row.selected);
        return <details className="v2-shopping-retailer" key={group.retailer} open={["Carrefour", "Intermarché", "Auchan", "U"].includes(group.retailer) || chosen > 0}>
          <summary><strong>{group.retailer}</strong><span>{group.rows.length} magasin{group.rows.length > 1 ? "s" : ""} · {chosen} sélectionné{chosen > 1 ? "s" : ""}</span></summary>
          {inside.length > 1 && <button type="button" className="v2-shopping-text-button" onClick={() => chooseStores(inside.map(row => row.store), !allInside)}>
            {allInside ? "Désélectionner les magasins affichés dans le rayon" : "Sélectionner les magasins affichés dans le rayon"}</button>}
          <ul>{group.rows.map(({ store, distance, selected, outside }) => <li key={store.id} className={selected ? "is-selected" : ""}>
            <label><input type="checkbox" checked={selected} aria-label={`Choisir ${store.name}, ${store.address || store.id}`}
              onChange={event => chooseStores([store], event.target.checked)} />
              <span><strong>{store.name}</strong> <span className="v2-store-mode v2-store-mode-in_store">Magasin physique</span><small>{store.address || "Adresse non renseignée"}</small></span></label>
            <div className="v2-shopping-store-distance"><strong>{distance === null ? "Distance inconnue" : distanceLabel(distance)}</strong>{outside && <small>Hors rayon · conservé</small>}</div>
            <div className="v2-shopping-store-links">{store.website && <a href={store.website} target="_blank" rel="noopener noreferrer">Site du magasin ↗</a>}
              <a href={store.sourceUrl} target="_blank" rel="noopener noreferrer">Voir sur la carte ↗</a></div>
          </li>)}</ul>
        </details>;
      })}</div>
      {area && <p className="v2-settings-note">Recherche du {new Date(area.fetchedAt).toLocaleString("fr-FR")}. L’annuaire peut être incomplet ; les services drive et livraison sont à confirmer auprès de l’enseigne.</p>}
    </>}
    {!area && !count && !busy && <p className="v2-shopping-stores-empty">Localisez votre adresse pour découvrir les supermarchés et supérettes à proximité, puis cochez plusieurs magasins dans chaque enseigne.</p>}
    </details>
    <p className="v2-settings-note">Cette liste conserve vos préférences. Les recherches compatibles utilisent le magasin coché ; les autres demandent de choisir le magasin et le mode sur le site de l’enseigne.</p>
    <Link to="/v2/produits" className="v2-settings-link">Rechercher des produits →</Link>
    <p className="v2-shopping-stores-attribution">Adresses : <a href="https://adresse.data.gouv.fr/" target="_blank" rel="noopener noreferrer">BAN / IGN</a> · Magasins : <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© contributeurs OpenStreetMap, ODbL</a></p>
  </section>;
}
