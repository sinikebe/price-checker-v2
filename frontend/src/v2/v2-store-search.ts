/** Generic read-only search protocol. Store URLs and extraction logic live in private extensions. */
import { detectExtensions, type BrowserConnector } from "./v2-extension-bridge";
import type { SearchCandidate } from "./v2-search-selection";
import { readOnlineStores, readDeliveryArea, type DeliveryArea, type SavedStore } from "./v2-store-locator";

export type SearchTarget = {
  adapter: string; store_key: string; label: string; product_origin: string;
  channel: "drive" | "delivery" | "in_store" | "session";
  selection?: "saved_store"; resolve_products?: boolean;
};
export type StoreSource = { connector: BrowserConnector; target: SearchTarget; key: string; store?: { name: string; address: string; delivery_area?: DeliveryArea } };
export type StoreProduct = {
  ean: string; name: string; brand: string; quantity: string; url: string;
  price: number | null; unit_price_label: string; available: boolean;
  reference?: string; ean_options?: string[];
};
export type StoreSearchResult = {
  context: { name: string; channel: string; verified: boolean; channel_verified?: boolean; catalogue_channels?: ("drive" | "delivery")[];
    store_key?: string; store_url?: string; identification?: "store_url" | "store_id" | "preparation_label" | "delivery_area"; delivery_area?: DeliveryArea };
  items: StoreProduct[]; partial: boolean; skipped: number;
};
const text = (value: unknown, max: number) => typeof value === "string" && value.length <= max ? value.trim() : "";
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const key = (value: unknown) => text(value, 100) && /^[a-zA-Z0-9_-]+$/.test(String(value));
const channels = ["drive", "delivery", "in_store", "session"];

export function searchTargets(capability: unknown): SearchTarget[] {
  const data = record(capability);
  if (data.version !== 1 || !Array.isArray(data.targets) || data.targets.length > 30) return [];
  return data.targets.flatMap(raw => {
    const row = record(raw);
    if (!key(row.adapter) || !key(row.store_key) || !text(row.label, 150) || !channels.includes(String(row.channel))) return [];
    if ((row.selection !== undefined && row.selection !== "saved_store") || (row.resolve_products !== undefined && typeof row.resolve_products !== "boolean")) return [];
    try {
      const url = new URL(String(row.product_origin));
      if (url.protocol !== "https:" || url.origin !== row.product_origin) return [];
    } catch { return []; }
    return [{ adapter: String(row.adapter), store_key: String(row.store_key), label: String(row.label),
      product_origin: String(row.product_origin), channel: row.channel as SearchTarget["channel"],
      ...(row.selection === "saved_store" ? { selection: "saved_store" as const } : {}), ...(row.resolve_products === true ? { resolve_products: true } : {}) }];
  });
}
export function sourcesForStores(connectors: BrowserConnector[], saved: SavedStore[]): StoreSource[] {
  return connectors.flatMap(connector => searchTargets(connector.search).flatMap(target => {
    const source = (resolved: SearchTarget, store?: StoreSource["store"]) => ({ connector, target: resolved,
      key: `${connector.connector_id}:${connector.revision}:${resolved.adapter}:${resolved.channel}:${resolved.store_key}`, ...(store ? { store } : {}) });
    if (target.selection !== "saved_store") return [source(target)];
    return saved.filter(row => row.target.adapter === target.adapter && row.target.channel === target.channel &&
      row.target.site_origin === target.product_origin && (row.store.identification === "store_id" ||
        (row.store.identification === "delivery_area" && target.channel === "delivery" && !!readDeliveryArea(row.store.delivery_area))) && key(row.store.key) && row.store.name.length <= 130)
      .map(row => source({ ...target, store_key: row.store.key, label: `${row.store.name} · ${target.channel === "drive" ? "Drive" : "Livraison"}, ${row.store.address}` },
        { name: row.store.name, address: row.store.address, ...(row.store.delivery_area ? { delivery_area: row.store.delivery_area } : {}) }));
  }));
}
export async function discoverStoreSearch(userId: number | null = null): Promise<StoreSource[]> {
  const connectors = await detectExtensions();
  const needsSettings = connectors.some(connector => searchTargets(connector.search).some(target => target.selection === "saved_store"));
  let saved: SavedStore[] = [];
  // Unreadable settings only cost the stores saved in them: the other targets do not need any.
  if (needsSettings) try { saved = readOnlineStores(localStorage, userId).selected; } catch { /* no saved store */ }
  return sourcesForStores(connectors, saved);
}
function validEan(ean: string): boolean {
  if (!/^(?:\d{8}|\d{12,14})$/.test(ean) || /^0+$/.test(ean)) return false;
  const digits = [...ean].map(Number), check = digits.pop()!;
  return (10 - digits.reverse().reduce((sum, digit, index) => sum + digit * (index % 2 ? 1 : 3), 0) % 10) % 10 === check;
}
export function readStoreResult(value: unknown, target: SearchTarget): StoreSearchResult {
  const data = record(value), context = record(data.context);
  const catalogueChannels = context.catalogue_channels;
  const catalogueContext = Array.isArray(catalogueChannels) && catalogueChannels.length > 0 && catalogueChannels.length <= 2 &&
    catalogueChannels.every(channel => ["drive", "delivery"].includes(channel)) && new Set(catalogueChannels).size === catalogueChannels.length &&
    catalogueChannels.includes(context.channel) && context.verified === true && context.channel_verified === false &&
    context.identification === "store_id" && target.selection === "saved_store" && context.delivery_area === undefined;
  const deliveryArea = readDeliveryArea(context.delivery_area);
  const areaContext = context.identification === "delivery_area" && context.channel === "delivery" &&
    context.verified === false && context.channel_verified === true && target.selection === "saved_store" && target.channel === "delivery" && !!deliveryArea;
  if (!Array.isArray(data.items) || data.items.length > 100 || typeof data.partial !== "boolean" ||
      !text(context.name, 150) || !channels.includes(String(context.channel)) || typeof context.verified !== "boolean")
    throw new Error("invalid_result");
  if (target.channel !== "session" && (context.store_key !== target.store_key || context.channel !== target.channel || (!context.verified && !areaContext)))
    throw new Error("wrong_store");
  if ((context.verified && (!key(context.store_key) || context.channel === "session")) ||
      (context.store_key !== undefined && !key(context.store_key)) ||
      (context.channel_verified !== undefined && typeof context.channel_verified !== "boolean") ||
      (context.verified && context.channel_verified === false && !catalogueContext) ||
      (catalogueChannels !== undefined && !catalogueContext) ||
      (context.identification !== undefined && !["store_url", "store_id", "preparation_label", "delivery_area"].includes(String(context.identification))) ||
      (context.identification === "delivery_area" && !areaContext) || (context.delivery_area !== undefined && !areaContext) ||
      (areaContext && context.store_url !== undefined))
    throw new Error("invalid_result");
  let storeUrl: string | undefined;
  if (context.store_url !== undefined) {
    try {
      const url = new URL(String(context.store_url));
      if (url.origin !== target.product_origin || url.username || url.password || url.search || url.hash) throw new Error();
      storeUrl = url.href;
    } catch { throw new Error("invalid_result"); }
  }
  if ((context.identification === "store_url" && (!storeUrl || !context.verified)) ||
      (context.identification === "store_id" && !context.verified) ||
      (context.identification === "preparation_label" && (context.verified || context.store_key !== undefined)))
    throw new Error("invalid_result");
  const seen = new Set<string>();
  let skipped = Number.isSafeInteger(data.skipped) && Number(data.skipped) >= 0 ? Math.min(Number(data.skipped), 10000) : 0;
  const items = data.items.flatMap(raw => {
    const row = record(raw), ean = text(row.ean, 14), name = text(row.name, 250);
    const reference = key(row.reference) ? String(row.reference) : "";
    const deferred = row.ean === "" && target.resolve_products === true && !!reference;
    if ((!validEan(ean) && !deferred) || !name || typeof row.available !== "boolean") { skipped++; return []; }
    let ean_options: string[] | undefined;
    if (row.ean_options !== undefined) {
      if (!deferred || !Array.isArray(row.ean_options) || row.ean_options.length < 2 || row.ean_options.length > 20 || row.ean_options.some(value => typeof value !== "string" || !validEan(value))) { skipped++; return []; }
      ean_options = [...new Map((row.ean_options as string[]).map(code => [code.padStart(14, "0"), code])).values()];
      if (ean_options.length < 2) { skipped++; return []; }
    }
    const canonical = ean ? ean.padStart(14, "0") : `reference:${reference}`;
    if (seen.has(canonical)) return [];
    let url: URL;
    try {
      url = new URL(String(row.url));
      if (url.origin !== target.product_origin || url.username || url.password) throw new Error();
    } catch { skipped++; return []; }
    const price = typeof row.price === "number" && Number.isFinite(row.price) && row.price > 0 && row.price < 10000
      && Math.abs(row.price * 100 - Math.round(row.price * 100)) < 0.00001 ? row.price : null;
    seen.add(canonical);
    return [{ ean, name, url: url.href, price, available: row.available, ...(reference ? { reference } : {}), ...(ean_options ? { ean_options } : {}),
      brand: text(row.brand, 150), quantity: text(row.quantity, 100), unit_price_label: price ? text(row.unit_price_label, 80) : "" }];
  });
  return { context: { name: String(context.name), channel: String(context.channel), verified: context.verified,
      ...(typeof context.channel_verified === "boolean" ? { channel_verified: context.channel_verified } : {}),
      ...(catalogueContext ? { catalogue_channels: catalogueChannels as ("drive" | "delivery")[] } : {}),
      ...(context.store_key !== undefined ? { store_key: String(context.store_key) } : {}),
      ...(storeUrl ? { store_url: storeUrl } : {}),
      ...(context.identification ? { identification: context.identification as StoreSearchResult["context"]["identification"] } : {}),
      ...(deliveryArea ? { delivery_area: deliveryArea } : {}) },
    items, skipped, partial: data.partial };
}
export const storeCandidate = (item: StoreProduct): SearchCandidate => {
  if (!validEan(item.ean)) throw new Error("missing_ean");
  return { code: item.ean, name: item.name, brand: item.brand, quantity: item.quantity, image: null };
};

export function searchStore(source: StoreSource, query: string, signal: AbortSignal, timeoutMs = 60000): Promise<StoreSearchResult> {
  const term = query.trim().replace(/\s+/g, " ");
  if (term.length < 2 || term.length > 100) return Promise.reject(new Error("invalid_query"));
  return requestStore(source, { type: "search", query: term }, signal, timeoutMs);
}
export async function resolveStoreProduct(source: StoreSource, item: StoreProduct, signal: AbortSignal, expectedContext: StoreSearchResult["context"]): Promise<StoreProduct> {
  if (!source.target.resolve_products || !item.reference) throw new Error("missing_ean");
  const result = await requestStore(source, { type: "resolve-product", reference: item.reference, product_url: item.url }, signal, 90000);
  const identity = (context: StoreSearchResult["context"]) => JSON.stringify([context.name, context.channel, context.store_key,
    context.verified, context.channel_verified, context.identification, context.store_url, context.delivery_area?.city,
    context.delivery_area?.postcode, context.catalogue_channels ? [...context.catalogue_channels].sort() : null]);
  if (!expectedContext || identity(result.context) !== identity(expectedContext)) throw new Error("context_changed");
  if (result.items.length !== 1 || result.items[0].reference !== item.reference || result.items[0].url !== item.url ||
      (!result.items[0].ean && !result.items[0].ean_options)) throw new Error("wrong_product");
  if (!result.items[0].available) throw new Error("product_unavailable");
  return result.items[0];
}
function requestStore(source: StoreSource, payload: Record<string, string>, signal: AbortSignal, timeoutMs: number): Promise<StoreSearchResult> {
  const { connector_id, version, revision } = source.connector;
  const identity = { connector_id, version, revision };
  const id = "search-" + crypto.randomUUID();
  return new Promise((resolve, reject) => {
    let finished = false;
    const cleanup = () => { finished = true; window.clearTimeout(timer); window.removeEventListener("message", listen); signal.removeEventListener("abort", cancel); };
    const stop = (reason: string) => {
      if (finished) return;
      window.postMessage({ source: "pc-app", type: "cancel", id, ...identity }, window.location.origin);
      cleanup(); reject(new Error(reason));
    };
    const cancel = () => stop("cancelled");
    const listen = (event: MessageEvent) => {
      const data = event.data;
      if (finished || event.source !== window || event.origin !== window.location.origin || data?.source !== "pc-ext" ||
          data.id !== id || data.connector_id !== connector_id || data.revision !== revision) return;
      if (data.type === "aborted") { cleanup(); reject(new Error(text(data.reason, 100) || "failed")); }
      if (data.type === "search-results") {
        try {
          const result = readStoreResult(data, source.target), area = result.context.delivery_area, expectedArea = source.store?.delivery_area;
          // An area answered for a saved physical store is another choice too.
          if (area?.city !== expectedArea?.city || area?.postcode !== expectedArea?.postcode) throw new Error("wrong_store");
          cleanup(); resolve(result);
        }
        catch (error) { cleanup(); reject(error); }
      }
    };
    const timer = window.setTimeout(() => stop("timeout"), timeoutMs);
    if (signal.aborted) { cancel(); return; }
    signal.addEventListener("abort", cancel, { once: true });
    window.addEventListener("message", listen);
    window.postMessage({ source: "pc-app", ...payload, id, ...identity,
      adapter: source.target.adapter, storeHint: source.target.store_key,
      ...(source.store ? { channel: source.target.channel, store: source.store } : {}) }, window.location.origin);
  });
}
export function searchProblem(error: unknown): string {
  const reason = error instanceof Error ? error.message : "failed";
  return ({ challenge: "Le site demande une vérification ou refuse l’accès. Recherche arrêtée ; ouvrez le site pour continuer.",
    wrong_store: "Le magasin ou le mode actif ne correspond pas au choix. Aucun résultat n’a été retenu.",
    context_changed: "Le magasin ou le mode a changé pendant la recherche. Relancez-la dans le contexte souhaité.",
    context_unconfirmed: "L’extension n’a pas pu identifier le magasin actif. Vérifiez le magasin et le mode sur le site, puis relancez la recherche.",
    interaction_required: "Une fenêtre du site attend une action. Fermez-la ou terminez le choix du magasin, puis relancez la recherche.",
    unsupported_mode: "Ce mode n’est pas encore pris en charge. Choisissez Drive ou Livraison sur le site du magasin.",
    cancelled: "Recherche annulée.", busy: "L’extension effectue déjà une lecture. Réessayez une fois celle-ci terminée.",
    timeout: "Le magasin n’a pas répondu à temps. La recherche a été arrêtée.",
    not_ready: "La page du magasin n’est pas prête. Vérifiez le magasin et les éventuelles demandes du site.",
    invalid_address: "Indiquez une adresse avec un seul code postal, ou une commune et son code postal.",
    no_location: "Aucune commune trouvée sur le site. Vérifiez la commune ou le code postal indiqué.",
    address_changed: "La localisation a changé pendant la recherche. Confirmez à nouveau la commune ou l’adresse.",
    site_error: "Le site de l’enseigne signale une erreur. La recherche a été arrêtée.",
    store_unavailable: "Le magasin choisi n’est plus proposé pour ce retrait. Actualisez vos magasins dans les paramètres.",
    missing_ean: "La fiche ne donne pas de code-barres exploitable. Cette référence n’a pas été épinglée.",
    wrong_product: "La fiche ouverte ne correspond pas à la référence demandée. Elle n’a pas été épinglée.",
    product_unavailable: "Cette référence n’est plus disponible dans le magasin choisi.",
    invalid_result: "Les résultats du magasin ne sont pas exploitables avec cette version de l’extension." } as Record<string, string>)[reason]
    || "L’extension n’a pas pu lire cette recherche. Ouvrez le site du magasin pour vérifier son accès.";
}
