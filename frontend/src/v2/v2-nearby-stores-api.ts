import { geoPoint, readAddresses, readNearbyStores, STORE_RADII, type GeoPoint } from "./v2-nearby-stores";

const GEOCODER = "https://data.geopf.fr/geocodage/search";
const OVERPASS = "https://overpass.openstreetmap.fr/api/interpreter";

/** Explicit user actions only. No account cookie, address in app URLs, retry, or server-side copy. */
async function externalJson(url: string, options: RequestInit, signal: AbortSignal, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  try {
    if (signal.aborted) abort();
    const response = await fetch(url, { ...options, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal: controller.signal });
    if (!response.ok) throw new Error(response.status === 429 ? "rate_limited" : "service_unavailable");
    return await response.json();
  } finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
}
export async function locateShoppingAddress(query: string, signal: AbortSignal) {
  const q = query.trim().replace(/\s+/g, " ");
  if (q.length < 5 || q.length > 200) throw new Error("address_required");
  const parameters = new URLSearchParams({ q, index: "address", limit: "5", autocomplete: "false" });
  return readAddresses(await externalJson(`${GEOCODER}?${parameters}`, {}, signal, 12000));
}
export async function findNearbyStores(point: GeoPoint, radiusKm: number, signal: AbortSignal) {
  if (!geoPoint(point) || !STORE_RADII.includes(radiusKm as typeof STORE_RADII[number])) throw new Error("invalid_area");
  const query = `[out:json][timeout:20];nwr["shop"~"^(supermarket|convenience|frozen_food)$"](around:${radiusKm * 1000},${point.lat.toFixed(6)},${point.lon.toFixed(6)});out center tags 1001;`;
  const data = await externalJson(OVERPASS, { method: "POST", body: new URLSearchParams({ data: query }) }, signal, 28000);
  return readNearbyStores(data, point, radiusKm);
}
