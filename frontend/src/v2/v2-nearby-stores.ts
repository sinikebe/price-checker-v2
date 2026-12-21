/** Local shopping preferences. Geographic references are not connector/store identities. */
export type GeoPoint = { lat: number; lon: number };
export type ShoppingAddress = GeoPoint & { label: string; precision: string };
export type NearbyStore = GeoPoint & {
  id: string; name: string; retailer: string; address: string; website: string; sourceUrl: string;
};
export type StoreArea = { center: GeoPoint; radiusKm: number; fetchedAt: string; stores: NearbyStore[]; partial: boolean };
export type ShoppingStores = { version: 1; address: ShoppingAddress | null; radiusKm: number; selected: NearbyStore[]; area: StoreArea | null };
export const STORE_RADII = [2, 5, 10, 20] as const;
export const EMPTY_SHOPPING_STORES: ShoppingStores = { version: 1, address: null, radiusKm: 5, selected: [], area: null };
export const shoppingStoresKey = (userId: number | null) => `v2:shopping-stores:${userId ?? "guest"}`;
export const SHOPPING_STORES_CHANGED = "v2:shopping-stores-changed";
const MAX_STORES = 1000;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max = 200) => typeof value === "string" && value.length <= max ? value.trim() : "";
export const foldStoreText = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("fr").replace(/[^a-z0-9]+/g, " ").trim();
export function geoPoint(value: unknown): GeoPoint | null {
  const { lat, lon } = record(value);
  return typeof lat === "number" && Number.isFinite(lat) && lat >= -90 && lat <= 90
    && typeof lon === "number" && Number.isFinite(lon) && lon >= -180 && lon <= 180 ? { lat, lon } : null;
}
export function publicWebsite(value: unknown): string {
  try {
    const url = new URL(text(value, 1500));
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return "";
    return url.href;
  } catch { return ""; }
}
export function distanceKm(a: GeoPoint, b: GeoPoint): number {
  const radians = (value: number) => value * Math.PI / 180;
  const h = Math.sin(radians(b.lat - a.lat) / 2) ** 2
    + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(radians(b.lon - a.lon) / 2) ** 2;
  return 6371.0088 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}
export const distanceLabel = (km: number) => km < 1
  ? `${Math.max(0, Math.round(km * 1000 / 10) * 10)} m`
  : `${km.toLocaleString("fr-FR", { maximumFractionDigits: 1 })} km`;
export const sameLocation = (a: GeoPoint, b: GeoPoint) => a.lat === b.lat && a.lon === b.lon;

/** Public display taxonomy only; never used to assign a retailer's prices or change its session. */
export function retailerLabel(brand: string, name: string): string {
  const value = foldStoreText(brand || name);
  if (/^carrefour\b/.test(value)) return "Carrefour";
  if (/^intermarche\b/.test(value)) return "Intermarché";
  if (/^(?:auchan|auchan supermarche)\b/.test(value)) return "Auchan";
  if (/^(?:(?:super|hyper|marche|systeme|cooperative) u\b|u(?: express| utile| drive)?$|utile$)/.test(value)) return "U";
  if (/^(?:e )?leclerc\b/.test(value)) return "E.Leclerc";
  return brand || "Autres magasins";
}

function cleanStore(value: unknown): NearbyStore | null {
  const raw = record(value), point = geoPoint(raw);
  if (!point || !/^osm:(node|way|relation):[1-9]\d{0,15}$/.test(text(raw.id, 80)) || !text(raw.name) || !text(raw.retailer)) return null;
  const [, type, id] = String(raw.id).split(":");
  return { ...point, id: String(raw.id), name: text(raw.name), retailer: text(raw.retailer), address: text(raw.address, 400),
    website: publicWebsite(raw.website), sourceUrl: `https://www.openstreetmap.org/${type}/${id}` };
}
function storeList(value: unknown, limit: number): NearbyStore[] {
  if (!Array.isArray(value)) return [];
  const unique = new Map<string, NearbyStore>();
  for (const raw of value.slice(0, MAX_STORES + 1)) { const store = cleanStore(raw); if (store && !unique.has(store.id)) unique.set(store.id, store); }
  return [...unique.values()].slice(0, limit);
}
export function cleanShoppingStores(value: unknown): ShoppingStores {
  const raw = record(value);
  if (raw.version !== 1) return { ...EMPTY_SHOPPING_STORES };
  const addr = record(raw.address), point = geoPoint(addr);
  const address = point && text(addr.label, 300) ? { ...point, label: text(addr.label, 300), precision: text(addr.precision, 30) } : null;
  const radiusKm = STORE_RADII.includes(raw.radiusKm as typeof STORE_RADII[number]) ? Number(raw.radiusKm) : 5;
  const area = record(raw.area), center = geoPoint(area.center);
  const validArea = address && center && sameLocation(address, center) && STORE_RADII.includes(area.radiusKm as typeof STORE_RADII[number])
    && typeof area.fetchedAt === "string" && Number.isFinite(Date.parse(area.fetchedAt));
  return { version: 1, address, radiusKm, selected: storeList(raw.selected, 200),
    area: validArea ? { center, radiusKm: Number(area.radiusKm), fetchedAt: area.fetchedAt as string,
      partial: area.partial === true, stores: storeList(area.stores, MAX_STORES) } : null };
}
type LocalStorage = Pick<Storage, "getItem" | "setItem">;
export function readShoppingStores(storage: LocalStorage, userId: number | null): ShoppingStores {
  return cleanShoppingStores(JSON.parse(storage.getItem(shoppingStoresKey(userId)) ?? "null"));
}
export function writeShoppingStores(storage: LocalStorage, userId: number | null, value: ShoppingStores): ShoppingStores {
  const clean = cleanShoppingStores(value);
  storage.setItem(shoppingStoresKey(userId), JSON.stringify(clean));
  return clean;
}

export function readAddresses(value: unknown): ShoppingAddress[] {
  const raw = record(value);
  if (!Array.isArray(raw.features)) throw new Error("address_response");
  const result = new Map<string, ShoppingAddress>();
  for (const feature of raw.features.slice(0, 5)) {
    const row = record(feature), geometry = record(row.geometry), properties = record(row.properties);
    const coordinates = geometry.coordinates;
    if (geometry.type !== "Point" || !Array.isArray(coordinates) || !/^\d{5}$/.test(text(properties.postcode, 5))) continue;
    const point = geoPoint({ lon: coordinates[0], lat: coordinates[1] });
    const label = text(properties.label, 300), precision = text(properties.type, 30);
    if (point && label) result.set(label, { ...point, label, precision });
  }
  return [...result.values()];
}

/** OSM references remain separate, even when two shops share a brand or an address. */
export function readNearbyStores(value: unknown, center: GeoPoint, radiusKm: number): { stores: NearbyStore[]; partial: boolean } {
  const raw = record(value);
  if (!Array.isArray(raw.elements) || raw.remark) throw new Error("stores_response");
  const found: NearbyStore[] = [];
  for (const element of raw.elements.slice(0, MAX_STORES + 1)) {
    const row = record(element), tags = record(row.tags);
    if (!["supermarket", "convenience", "frozen_food"].includes(String(tags.shop))
      || tags.disused === "yes" || tags.abandoned === "yes" || tags.closed === "yes" || tags.access === "private") continue;
    const point = geoPoint(row.center ?? row);
    if (!point || distanceKm(center, point) > radiusKm) continue;
    const brand = text(tags.brand), name = text(tags["name:fr"]) || text(tags.name) || brand;
    const street = [text(tags["addr:housenumber"], 30), text(tags["addr:street"])].filter(Boolean).join(" ");
    const place = [text(tags["addr:postcode"], 20), text(tags["addr:city"])].filter(Boolean).join(" ");
    const branch = text(tags.branch, 100);
    const store = cleanStore({ ...point, id: `osm:${row.type}:${row.id}`, name: branch && !name.includes(branch) ? `${name} · ${branch}` : name,
      retailer: retailerLabel(brand, name), address: [street, place].filter(Boolean).join(", "), website: tags.website || tags["contact:website"] });
    if (store) found.push(store);
  }
  return { stores: storeList(found, MAX_STORES).sort((a, b) => distanceKm(center, a) - distanceKm(center, b) || a.id.localeCompare(b.id)),
    partial: raw.elements.length > MAX_STORES };
}

export function storeGroups(preferences: ShoppingStores, query = "", selectedOnly = false) {
  const selectedIds = new Set(preferences.selected.map(store => store.id));
  const stores = new Map(preferences.selected.map(store => [store.id, store]));
  const center = preferences.address;
  for (const store of preferences.area?.stores ?? []) {
    if (center && distanceKm(center, store) <= preferences.radiusKm || selectedIds.has(store.id)) stores.set(store.id, store);
  }
  const groups = new Map<string, { store: NearbyStore; distance: number | null; selected: boolean; outside: boolean }[]>();
  const search = foldStoreText(query);
  for (const store of stores.values()) {
    const selected = selectedIds.has(store.id);
    if (selectedOnly && !selected || search && !foldStoreText(`${store.retailer} ${store.name} ${store.address}`).includes(search)) continue;
    const distance = center ? distanceKm(center, store) : null;
    const group = groups.get(store.retailer) ?? [];
    group.push({ store, distance, selected, outside: distance !== null && distance > preferences.radiusKm });
    groups.set(store.retailer, group);
  }
  return [...groups].map(([retailer, rows]) => ({ retailer, rows: rows.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity) || a.store.name.localeCompare(b.store.name, "fr")) }))
    .sort((a, b) => a.retailer === "Autres magasins" ? 1 : b.retailer === "Autres magasins" ? -1 : a.retailer.localeCompare(b.retailer, "fr"));
}
