import type { BrowserConnector } from "./v2-extension-bridge";

/** Generic browser protocol. Retailer navigation and selectors stay in the private extension. */
export type LocationTarget = { adapter: string; label: string; channel: "drive" | "delivery"; site_origin: string; location_precision?: "city" };
export type LocationSource = { connector: BrowserConnector; target: LocationTarget };
export type DeliveryArea = { city: string; postcode: string };
export type LocatedStore = { key: string; name: string; address: string; distance_km: number | null; channel: "drive" | "delivery"; services: string[]; identification: "name_address" | "store_id" | "delivery_area"; delivery_area?: DeliveryArea; distance_origin?: { label: string; precision: "city" } };
export type StoreLocations = { kind: "stores"; address: string; stores: LocatedStore[]; source_url: string; partial: boolean; skipped: number };
export type AddressLocations = { kind: "addresses"; addresses: string[]; source_url: string };
export type LocationResult = StoreLocations | AddressLocations;
export type SavedStore = { target: LocationTarget; store: LocatedStore; source_url: string; originAddress: string };
export type OnlineStorePreferences = { version: 1; query: string; selected: SavedStore[]; result: { target: LocationTarget; data: StoreLocations; date: string } | null };
export const EMPTY_ONLINE_STORES: OnlineStorePreferences = { version: 1, query: "", selected: [], result: null };
export const onlineStoresKey = (userId: number | null) => `v2:online-stores:${userId ?? "guest"}`;
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max: number) => typeof value === "string" && value.length <= max && [...value].every(char => char.charCodeAt(0) >= 32) ? value.trim() : "";
export function readDeliveryArea(value: unknown): DeliveryArea | null {
  const row = record(value), city = text(row.city, 100), postcode = text(row.postcode, 5);
  return city && /^\d{5}$/.test(postcode) ? { city, postcode } : null;
}
function safeUrl(value: unknown, origin?: string) {
  try { const url = new URL(String(value)); return url.protocol === "https:" && !url.username && !url.password && url.href.length <= 1500 && (!origin || url.origin === origin) ? url.href : ""; } catch { return ""; }
}
function readTarget(value: unknown): LocationTarget | null {
  const raw = record(value), adapter = text(raw.adapter, 64), label = text(raw.label, 80), url = safeUrl(raw.site_origin);
  if (!/^[a-z][a-z0-9_-]+$/.test(adapter) || !label || !url || new URL(url).origin !== raw.site_origin || !["drive", "delivery"].includes(String(raw.channel))) return null;
  if (raw.location_precision !== undefined && raw.location_precision !== "city") return null;
  return { adapter, label, site_origin: String(raw.site_origin), channel: raw.channel as LocationTarget["channel"], ...(raw.location_precision === "city" ? { location_precision: "city" as const } : {}) };
}
export function locationSources(connectors: BrowserConnector[]): LocationSource[] {
  return connectors.flatMap(connector => {
    const capability = record(connector.store_locator);
    if (capability.version !== 1 || !Array.isArray(capability.targets)) return [];
    const seen = new Set<string>();
    return capability.targets.slice(0, 20).flatMap(raw => {
      const target = readTarget(raw), id = target && `${target.adapter}:${target.channel}`;
      if (!target || !id || seen.has(id)) return []; seen.add(id); return [{ connector, target }];
    });
  });
}
export function readLocationResult(value: unknown, target: LocationTarget): LocationResult {
  const raw = record(value), source_url = safeUrl(raw.source_url, target.site_origin);
  const invalid = () => { throw new Error("invalid_result"); };
  if (!source_url) return invalid();
  if (raw.kind === "addresses" && Array.isArray(raw.addresses) && raw.addresses.length <= 10) {
    const addresses = raw.addresses.map(value => text(value, 250));
    if (!addresses.length || addresses.some(value => value.length < 5)) return invalid();
    return { kind: "addresses", addresses: [...new Set(addresses)], source_url };
  }
  if (raw.kind !== "stores" || !Array.isArray(raw.stores) || raw.stores.length > 100 || !text(raw.address, 250) || typeof raw.partial !== "boolean") return invalid();
  const seen = new Set<string>();
  const stores = raw.stores.map(value => {
    const row = record(value), key = text(row.key, 1000), name = text(row.name, 250), address = text(row.address, 300);
    const area = row.identification === "delivery_area", delivery_area = readDeliveryArea(row.delivery_area);
    if (!key || !name || !address || row.channel !== target.channel ||
      (area ? target.channel !== "delivery" || row.distance_km !== null || !delivery_area || row.distance_origin !== undefined :
        row.delivery_area !== undefined || typeof row.distance_km !== "number" || !Number.isFinite(row.distance_km) || row.distance_km < 0 || row.distance_km > 1000) ||
      !["name_address", "store_id", "delivery_area"].includes(String(row.identification)) || !Array.isArray(row.services) || row.services.length > 10 || row.services.some(value => !text(value, 100)) || seen.has(key)) return invalid();
    seen.add(key);
    let distance_origin: LocatedStore["distance_origin"];
    if (row.distance_origin !== undefined) {
      const origin = record(row.distance_origin), label = text(origin.label, 250);
      if (origin.precision !== "city" || label.length < 5) return invalid();
      distance_origin = { label, precision: "city" };
    }
    return { key, name, address, distance_km: row.distance_km as number | null, channel: target.channel,
      services: row.services.map(value => text(value, 100)), identification: row.identification as LocatedStore["identification"], ...(delivery_area ? { delivery_area } : {}), ...(distance_origin ? { distance_origin } : {}) };
  });
  return { kind: "stores", source_url, address: text(raw.address, 250), stores, partial: raw.partial,
    skipped: typeof raw.skipped === "number" && Number.isSafeInteger(raw.skipped) && raw.skipped >= 0 ? Math.min(raw.skipped, 10000) : 0 };
}
export const savedStoreKey = ({ target, store }: SavedStore) => `${target.adapter}:${target.channel}:${store.key}`;
export function readOnlineStores(storage: Pick<Storage, "getItem">, userId: number | null): OnlineStorePreferences {
  const raw = record(JSON.parse(storage.getItem(onlineStoresKey(userId)) ?? "null"));
  if (raw.version !== 1) return { ...EMPTY_ONLINE_STORES };
  const selected: SavedStore[] = [], seen = new Set<string>();
  if (Array.isArray(raw.selected)) for (const value of raw.selected.slice(0, 200)) {
    const row = record(value), target = readTarget(row.target);
    if (!target || typeof row.originAddress !== "string") continue;
    try {
      const originAddress = text(row.originAddress, 250);
      const data = readLocationResult({ kind: "stores", source_url: row.source_url, address: originAddress || "Adresse effacée", stores: [row.store], partial: false }, target) as StoreLocations;
      const saved = { target, store: data.stores[0], source_url: data.source_url, originAddress }, key = savedStoreKey(saved);
      if (!seen.has(key)) { seen.add(key); selected.push(saved); }
    } catch { /* Discard malformed entries, never turn them into verified stores. */ }
  }
  let result: OnlineStorePreferences["result"] = null;
  const cached = record(raw.result), target = readTarget(cached.target);
  if (target && typeof cached.date === "string" && Number.isFinite(Date.parse(cached.date))) {
    try { const data = readLocationResult(cached.data, target); if (data.kind === "stores") result = { target, data, date: cached.date }; } catch { /* invalid cache */ }
  }
  return { version: 1, query: text(raw.query, 250), selected, result };
}
export function writeOnlineStores(storage: Pick<Storage, "setItem">, userId: number | null, value: OnlineStorePreferences) {
  const clean = readOnlineStores({ getItem: () => JSON.stringify(value) }, userId);
  storage.setItem(onlineStoresKey(userId), JSON.stringify(clean)); return clean;
}
export const forgetOnlineAddress = (prefs: OnlineStorePreferences): OnlineStorePreferences => ({
  ...prefs, query: "", result: null, selected: prefs.selected.map(row => {
    const store = { ...row.store }; delete store.distance_origin;
    return { ...row, store, originAddress: "" };
  }),
});

export function locateStores(source: LocationSource, address: string, selectedAddress: string | undefined, signal: AbortSignal, timeoutMs = 60000): Promise<LocationResult> {
  const query = text(address, 250);
  if (query.length < 5 || (selectedAddress !== undefined && text(selectedAddress, 250).length < 5)) return Promise.reject(new Error("invalid_address"));
  const { connector_id, version, revision } = source.connector, identity = { connector_id, version, revision };
  const id = "locations-" + crypto.randomUUID();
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
      if (finished || event.source !== window || event.origin !== window.location.origin || data?.source !== "pc-ext" || data.id !== id || data.connector_id !== connector_id || data.revision !== revision) return;
      if (data.type === "aborted") { cleanup(); reject(new Error(text(data.reason, 100) || "failed")); }
      if (data.type === "store-locations") {
        try { const result = readLocationResult(data, source.target); cleanup(); resolve(result); } catch (error) { cleanup(); reject(error); }
      }
    };
    const timer = window.setTimeout(() => stop("timeout"), timeoutMs);
    if (signal.aborted) { cancel(); return; }
    signal.addEventListener("abort", cancel, { once: true }); window.addEventListener("message", listen);
    window.postMessage({ source: "pc-app", type: "locate-stores", id, ...identity, adapter: source.target.adapter, channel: source.target.channel,
      address: query, ...(selectedAddress === undefined ? {} : { selected_address: selectedAddress }) }, window.location.origin);
  });
}
