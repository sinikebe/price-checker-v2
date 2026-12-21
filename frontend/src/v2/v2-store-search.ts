/** Generic read-only search protocol. Store URLs and extraction logic live in private extensions. */
import { detectExtensions, type BrowserConnector } from "./v2-extension-bridge";
import type { SearchCandidate } from "./v2-search-selection";

export type SearchTarget = {
  adapter: string; store_key: string; label: string; product_origin: string;
  channel: "drive" | "delivery" | "in_store" | "session";
};
export type StoreSource = { connector: BrowserConnector; target: SearchTarget; key: string };
export type StoreProduct = {
  ean: string; name: string; brand: string; quantity: string; url: string;
  price: number | null; unit_price_label: string; available: boolean;
};
export type StoreSearchResult = {
  context: { name: string; channel: string; verified: boolean; channel_verified?: boolean;
    store_key?: string; store_url?: string; identification?: "store_url" | "preparation_label" };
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
    try {
      const url = new URL(String(row.product_origin));
      if (url.protocol !== "https:" || url.origin !== row.product_origin) return [];
    } catch { return []; }
    return [{ adapter: String(row.adapter), store_key: String(row.store_key), label: String(row.label),
      product_origin: String(row.product_origin), channel: row.channel as SearchTarget["channel"] }];
  });
}
export async function discoverStoreSearch(): Promise<StoreSource[]> {
  return (await detectExtensions()).flatMap(connector => searchTargets(connector.search).map(target => ({ connector, target,
    key: `${connector.connector_id}:${connector.revision}:${target.adapter}:${target.store_key}` })));
}
function validEan(ean: string): boolean {
  if (!/^(?:\d{8}|\d{12,14})$/.test(ean) || /^0+$/.test(ean)) return false;
  const digits = [...ean].map(Number), check = digits.pop()!;
  return (10 - digits.reverse().reduce((sum, digit, index) => sum + digit * (index % 2 ? 1 : 3), 0) % 10) % 10 === check;
}
export function readStoreResult(value: unknown, target: SearchTarget): StoreSearchResult {
  const data = record(value), context = record(data.context);
  if (!Array.isArray(data.items) || data.items.length > 100 || typeof data.partial !== "boolean" ||
      !text(context.name, 150) || !channels.includes(String(context.channel)) || typeof context.verified !== "boolean")
    throw new Error("invalid_result");
  if (target.channel !== "session" && (context.store_key !== target.store_key || context.channel !== target.channel || !context.verified))
    throw new Error("wrong_store");
  if ((context.verified && (!key(context.store_key) || context.channel === "session")) ||
      (context.store_key !== undefined && !key(context.store_key)) ||
      (context.channel_verified !== undefined && typeof context.channel_verified !== "boolean") ||
      (context.verified && context.channel_verified === false) ||
      (context.identification !== undefined && !["store_url", "preparation_label"].includes(String(context.identification))))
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
      (context.identification === "preparation_label" && (context.verified || context.store_key !== undefined)))
    throw new Error("invalid_result");
  const seen = new Set<string>();
  let skipped = Number.isSafeInteger(data.skipped) && Number(data.skipped) >= 0 ? Math.min(Number(data.skipped), 10000) : 0;
  const items = data.items.flatMap(raw => {
    const row = record(raw), ean = text(row.ean, 14), name = text(row.name, 250);
    if (!validEan(ean) || !name || typeof row.available !== "boolean") { skipped++; return []; }
    const canonical = ean.padStart(14, "0");
    if (seen.has(canonical)) return [];
    let url: URL;
    try {
      url = new URL(String(row.url));
      if (url.origin !== target.product_origin || url.username || url.password) throw new Error();
    } catch { skipped++; return []; }
    const price = typeof row.price === "number" && Number.isFinite(row.price) && row.price > 0 && row.price < 10000
      && Math.abs(row.price * 100 - Math.round(row.price * 100)) < 0.00001 ? row.price : null;
    seen.add(canonical);
    return [{ ean, name, url: url.href, price, available: row.available,
      brand: text(row.brand, 150), quantity: text(row.quantity, 100), unit_price_label: price ? text(row.unit_price_label, 80) : "" }];
  });
  return { context: { name: String(context.name), channel: String(context.channel), verified: context.verified,
      ...(typeof context.channel_verified === "boolean" ? { channel_verified: context.channel_verified } : {}),
      ...(context.store_key !== undefined ? { store_key: String(context.store_key) } : {}),
      ...(storeUrl ? { store_url: storeUrl } : {}),
      ...(context.identification ? { identification: context.identification as "store_url" | "preparation_label" } : {}) },
    items, skipped, partial: data.partial };
}
export const storeCandidate = (item: StoreProduct): SearchCandidate => ({
  code: item.ean, name: item.name, brand: item.brand, quantity: item.quantity, image: null,
});

export function searchStore(source: StoreSource, query: string, signal: AbortSignal, timeoutMs = 60000): Promise<StoreSearchResult> {
  const term = query.trim().replace(/\s+/g, " ");
  if (term.length < 2 || term.length > 100) return Promise.reject(new Error("invalid_query"));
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
        try { const result = readStoreResult(data, source.target); cleanup(); resolve(result); }
        catch (error) { cleanup(); reject(error); }
      }
    };
    const timer = window.setTimeout(() => stop("timeout"), timeoutMs);
    if (signal.aborted) { cancel(); return; }
    signal.addEventListener("abort", cancel, { once: true });
    window.addEventListener("message", listen);
    window.postMessage({ source: "pc-app", type: "search", id, ...identity,
      adapter: source.target.adapter, storeHint: source.target.store_key, query: term }, window.location.origin);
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
    invalid_result: "Les résultats du magasin ne sont pas exploitables avec cette version de l’extension." } as Record<string, string>)[reason]
    || "L’extension n’a pas pu lire cette recherche. Ouvrez le site du magasin pour vérifier son accès.";
}
