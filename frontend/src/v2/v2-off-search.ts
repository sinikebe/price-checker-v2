import { offImage, validBarcode, type OffMatch } from "./v2-off-browser";

/** Search and facets stay in the browser, never in the Price Checker database. */
const SEARCH_API = "https://search.openfoodfacts.org/search";
export const OFF_PAGE_SIZE = 20;
// images.selected is required by Search-a-licious to compute the thumbnail URL.
const FIELDS = "code,product_name,generic_name,brands,categories,quantity,lang,images.selected,image_front_small_url,ingredients_text,nutriments,labels,allergens,traces";
export type OffBrand = { id: string; name: string; keys: string[] };
export type OffCategory = { id: string; name: string; keys: string[] };
export type OffComparison = {
  productName: string; ingredients: string; nutrition: Record<string, number>;
  labels: string[] | null; allergens: string[] | null; traces: string[] | null;
};
export type OffSearchProduct = OffMatch & { genericName: string; brandKeys: string[]; categoryKeys?: string[]; comparison?: OffComparison };
export type OffSearchPage = {
  products: OffSearchProduct[]; brands: OffBrand[]; moreBrands: boolean;
  categories: OffCategory[]; moreCategories: boolean;
  total: number; exact: boolean; page: number; pages: number;
};
export type OffBrandFilter = { known: string[]; selected: string[]; other: boolean };
export type OffCategoryFilter = OffBrandFilter;
export type OffSearchRequest = { query: string; page?: number; brands?: OffBrandFilter; categories?: OffCategoryFilter; discoverAfter?: string[] };

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const strings = (value: unknown): string[] => Array.isArray(value) ? value.map(text).filter(Boolean) : [];
const integer = (value: unknown, fallback: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
export const identification = (value: string) => value.trim().replace(/\s+/g, " ").slice(0, 100);
const literal = (value: string) => '"' + value.replace(/[\\"]/g, "\\$&") + '"';
const brandName = (value: string) => value.replace(/^[a-z]{2}:/i, "").replace(/-/g, " ").replace(/\s+/g, " ").trim();
const brandId = (value: string) => brandName(value).normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("fr");
const categoryId = (value: string) => value.toLocaleLowerCase("en");

/** Taxonomy ids, not translated labels, identify categories. Case variants retain all original keys. */
export function mergeOffCategories(...lists: OffCategory[][]): OffCategory[] {
  const categories = new Map<string, OffCategory>();
  for (const item of lists.flat()) {
    const previous = categories.get(item.id);
    categories.set(item.id, previous ? { ...previous,
      name: previous.name === brandName(previous.keys[0]) ? item.name : previous.name,
      keys: [...new Set([...previous.keys, ...item.keys])] } : { ...item, keys: [...item.keys] });
  }
  return [...categories.values()].sort((a, b) => a.name.localeCompare(b.name, "fr", { sensitivity: "base" }));
}

/** Keep all raw OFF keys, including case/accent variants, behind one readable checkbox. */
export function mergeOffBrands(...lists: OffBrand[][]): OffBrand[] {
  const brands = new Map<string, OffBrand>();
  for (const item of lists.flat()) {
    const previous = brands.get(item.id);
    brands.set(item.id, previous ? { ...previous, keys: [...new Set([...previous.keys, ...item.keys])] }
      : { ...item, keys: [...item.keys] });
  }
  return [...brands.values()].sort((a, b) => a.name.localeCompare(b.name, "fr", { sensitivity: "base" }));
}

/** Only name/denomination or an exact barcode identify the product; a brand is a separate facet. */
export function offSearchQuery(request: OffSearchRequest): string {
  const query = identification(request.query);
  const identity = validBarcode(query) ? `code:${literal(query)}` : query.split(" ")
    .map(word => `(product_name:${literal(word)} OR generic_name:${literal(word)})`).join(" AND ");
  const parts = ['countries:"en:france"', identity];
  for (const [field, filter] of [["brands", request.brands], ["categories", request.categories]] as const) {
    if (filter && !(filter.other && filter.known.every(key => filter.selected.includes(key)))) {
      const alternatives: string[] = [];
      if (filter.selected.length) alternatives.push(`${field}:(${filter.selected.map(literal).join(" OR ")})`);
      if (filter.other && filter.known.length) alternatives.push(`(NOT ${field}:(${filter.known.map(literal).join(" OR ")}))`);
      // Selecting nothing is handled locally by searchOffCatalogue, without a network request.
      parts.push(alternatives.length ? `(${alternatives.join(" OR ")})` : 'NOT countries:"en:france"');
    }
  }
  if (request.discoverAfter?.length) parts.push(`NOT brands:(${request.discoverAfter.map(literal).join(" OR ")})`);
  return parts.join(" AND ");
}

export function parseOffSearchPage(payload: unknown): OffSearchPage {
  const body = record(payload);
  if (!Array.isArray(body.hits) || body.timed_out === true || Array.isArray(body.errors) && body.errors.length)
    throw new Error("Open Food Facts n’a pas pu terminer la recherche. Réessayez.");
  const facets = record(record(body.facets).brands);
  const items = Array.isArray(facets.items) ? facets.items.map(record) : [];
  const labels = new Map(items.map(item => [text(item.key), brandName(text(item.name) || text(item.key))]));
  const brands = items.flatMap(item => {
    const key = text(item.key);
    return key && !key.startsWith("--") && integer(item.count, 0) > 0
      ? [{ id: brandId(key), name: labels.get(key) || brandName(key), keys: [key] }] : [];
  });
  const categoryItems = record(record(body.facets).categories).items;
  const categoryFacets = Array.isArray(categoryItems) ? categoryItems.map(record) : [];
  const categories: OffCategory[] = categoryFacets.flatMap(item => {
    const key = text(item.key);
    return key && !key.startsWith("--") && integer(item.count, 0) > 0
      ? [{ id: categoryId(key), name: brandName(text(item.name) || key), keys: [key] }] : [];
  });
  const categoryNames = new Map(categories.map(item => [item.id, item.name]));
  const seen = new Set<string>();
  const products = body.hits.flatMap(value => {
    const item = record(value), code = text(item.code);
    if (!validBarcode(code) || seen.has(code)) return [];
    seen.add(code);
    const keys = strings(item.brands);
    const productBrands = keys.map(key => ({ id: brandId(key), name: labels.get(key) || brandName(key), keys: [key] }));
    brands.push(...productBrands);
    const categoryKeys = strings(item.categories).filter(key => !key.startsWith("--"));
    categories.push(...categoryKeys.map(key => ({ id: categoryId(key), name: categoryNames.get(categoryId(key)) || brandName(key), keys: [key] })));
    const name = text(item.product_name) || text(item.product_name_fr) || text(item.generic_name);
    return [{ code, name, genericName: text(item.generic_name), brandKeys: keys, categoryKeys,
      brand: mergeOffBrands(productBrands).map(brand => brand.name).join(", "), quantity: text(item.quantity),
      image: offImage(item.image_front_small_url), comparison: {
        productName: text(item.product_name) || text(item.product_name_fr), ingredients: text(item.ingredients_text),
        nutrition: Object.fromEntries(Object.entries(record(item.nutriments)).filter(([key, value]) => key.endsWith("_100g")
          && typeof value === "number" && Number.isFinite(value) && value >= 0)) as Record<string, number>,
        labels: Array.isArray(item.labels) ? strings(item.labels) : null,
        allergens: Array.isArray(item.allergens) ? strings(item.allergens) : null,
        traces: Array.isArray(item.traces) ? strings(item.traces) : null,
      } }];
  });
  const total = integer(body.count, products.length), page = Math.max(1, integer(body.page, 1));
  const size = Math.max(1, integer(body.page_size, OFF_PAGE_SIZE));
  return { products, brands: mergeOffBrands(brands), moreBrands: items.some(item => item.key === "--other--" && integer(item.count, 0) > 0),
    categories: mergeOffCategories(categories), moreCategories: categoryFacets.some(item => item.key === "--other--" && integer(item.count, 0) > 0),
    total, exact: body.is_count_exact !== false, page, pages: Math.max(1, Math.ceil(total / size)) };
}

// Small, short-lived memory cache. No localStorage, IndexedDB or server-side copy of OFF data.
const cached = new Map<string, { at: number; value: OffSearchPage }>();
export async function searchOffCatalogue(request: OffSearchRequest, signal?: AbortSignal): Promise<OffSearchPage> {
  if (emptyRequest(request))
    return { products: [], brands: [], moreBrands: false, categories: [], moreCategories: false, total: 0, exact: true, page: 1, pages: 1 };
  const params = new URLSearchParams({ q: offSearchQuery(request), page: String(request.page || 1),
    page_size: String(request.discoverAfter ? 1 : OFF_PAGE_SIZE), facets: "brands,categories", fields: FIELDS, langs: "fr", boost_phrase: "true" });
  const key = params.toString(), previous = cached.get(key);
  // Let a superseded render (including React StrictMode's first effect) cancel before starting I/O.
  await Promise.resolve();
  if (signal?.aborted) throw signal.reason;
  if (previous && Date.now() - previous.at < 5 * 60_000) return previous.value;
  const timeout = AbortSignal.timeout(20_000);
  const response = await fetch(`${SEARCH_API}?${key}`, { mode: "cors", credentials: "omit", cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (response.status === 429) throw new Error("Open Food Facts limite les recherches. Patientez une minute avant de réessayer.");
  if (!response.ok) throw new Error("La recherche Open Food Facts est indisponible pour le moment.");
  const value = parseOffSearchPage(await response.json());
  cached.delete(key); cached.set(key, { at: Date.now(), value });
  if (cached.size > 30) cached.delete(cached.keys().next().value!);
  return value;
}

const emptyRequest = (request: OffSearchRequest) => identification(request.query).length < 2
  || [request.brands, request.categories].some(filter => filter && !filter.other && !filter.selected.length);

// Stay within the search engine's result window. Never silently keep only its first pages.
export const OFF_SELECTION_LIMIT = 10_000;
const BULK_SIZE = 200;
export type OffSelectionProgress = { read: number; total: number };
function pause(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 1100);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** An explicit, finite snapshot of all matching EANs, not just the visible page. Fetch sequentially,
 * with a stable unique sort; cancellation or any partial response leaves the pinned selection intact. */
export async function collectOffSelection(request: OffSearchRequest, signal: AbortSignal,
  progress: (value: OffSelectionProgress) => void): Promise<{ products: OffSearchProduct[]; skipped: number }> {
  signal.throwIfAborted();
  if (emptyRequest(request)) return { products: [], skipped: 0 };
  const products = new Map<string, OffSearchProduct>(), seen = new Set<string>();
  let total: number | undefined, read = 0, skipped = 0;
  for (let page = 1; ; page++) {
    if (page > 1) await pause(signal);
    const params = new URLSearchParams({ q: offSearchQuery(request), page: String(page), page_size: String(BULK_SIZE),
      fields: "code,product_name,generic_name,brands,quantity,lang,images.selected,image_front_small_url", sort_by: "code", langs: "fr" });
    const response = await fetch(`${SEARCH_API}?${params}`, { mode: "cors", credentials: "omit", cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
    if (response.status === 429) throw new Error("Open Food Facts limite les recherches. Patientez une minute avant de réessayer. Aucun article n’a été ajouté.");
    if (!response.ok) throw new Error("Impossible de charger tous les résultats. Aucun article n’a été ajouté.");
    const payload: unknown = await response.json(); signal.throwIfAborted();
    const result = parseOffSearchPage(payload), body = record(payload), hits = body.hits as unknown[];
    if (!result.exact || result.total > OFF_SELECTION_LIMIT)
      throw new Error(`Affinez les filtres pour sélectionner au plus ${OFF_SELECTION_LIMIT.toLocaleString("fr-FR")} résultats en une fois. Aucun article n’a été ajouté.`);
    if (total !== undefined && result.total !== total || result.page !== page || body.page_size !== BULK_SIZE)
      throw new Error("Les résultats ont changé pendant le chargement. Relancez la sélection ; aucun article n’a été ajouté.");
    total = result.total;
    if (hits.length !== Math.min(BULK_SIZE, total - read))
      throw new Error("Open Food Facts a renvoyé une page incomplète. Aucun article n’a été ajouté.");
    for (const hit of hits) {
      const code = text(record(hit).code);
      if (seen.has(code)) throw new Error("Les pages se chevauchent. Relancez la sélection ; aucun article n’a été ajouté.");
      seen.add(code);
    }
    for (const item of result.products) products.set(item.code.padStart(14, "0"), item);
    skipped += hits.length - result.products.length;
    read += hits.length; progress({ read, total });
    signal.throwIfAborted();
    if (read >= total) break;
  }
  return { products: [...products.values()], skipped };
}
