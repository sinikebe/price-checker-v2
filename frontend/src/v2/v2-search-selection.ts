import { SELECTION_MAX_BARCODES, SELECTION_MAX_MEMBERS, type BasketItem, type BasketSelection } from "./v2-basket-storage";
import type { Product } from "./v2-products-api";
import type { OffSearchProduct } from "./v2-off-search";

/** Display facts stay in memory. Only identifiers enter the basket. */
export type SearchCandidate = {
  code: string; productId?: number; name: string; brand: string; quantity: string; image: string | null;
};
export const fromOff = (product: OffSearchProduct, productId?: number): SearchCandidate => ({
  code: product.code, productId, name: product.name, brand: product.brand, quantity: product.quantity, image: product.image,
});
export const fromCatalogue = (product: Product): SearchCandidate => ({
  code: /^(?:\d{8}|\d{12,14})$/.test(product.data.ean) ? product.data.ean : "", productId: product.id, name: product.data.name, brand: product.data.brand,
  quantity: product.data.quantity, image: null,
});
export const candidateKey = (item: SearchCandidate): string => item.code ? `ean:${item.code.padStart(14, "0")}` : `product:${item.productId}`;
export const sameCandidate = (a: SearchCandidate, b: SearchCandidate): boolean =>
  !!a.productId && a.productId === b.productId || !!a.code && !!b.code && candidateKey(a) === candidateKey(b);

export type SearchSelectionState = {
  items: SearchCandidate[]; name: string; error: string; busy: boolean;
  added: BasketSelection | null; generation: number;
};
export const emptySearchSelection = (): SearchSelectionState => ({ items: [], name: "", error: "", busy: false, added: null, generation: 0 });
export type SearchSelectionAction =
  | { type: "choose"; items: SearchCandidate[]; checked: boolean; suggestedName: string }
  | { type: "name"; name: string } | { type: "reset" } | { type: "start" }
  | { type: "error"; message: string } | { type: "added"; selection: BasketSelection };

export function searchSelectionReducer(state: SearchSelectionState, action: SearchSelectionAction): SearchSelectionState {
  if (action.type === "error") return { ...state, busy: false, error: action.message };
  if (action.type === "added") return { ...state, busy: false, added: action.selection, error: "" };
  if (state.busy) return state;
  if (action.type === "reset") return { ...emptySearchSelection(), generation: state.generation + 1 };
  if (state.added) return state;
  if (action.type === "start") return { ...state, busy: true, error: "" };
  if (action.type === "name") return { ...state, name: action.name.slice(0, 100), error: "" };
  let items = [...state.items];
  const codeKey = (item: SearchCandidate) => item.code ? candidateKey(item) : "";
  if (!action.checked) {
    const codes = new Set(action.items.filter(item => item.code).map(codeKey));
    const ids = new Set(action.items.filter(item => item.productId).map(item => item.productId));
    items = items.filter(item => !(item.code && codes.has(codeKey(item))) && !(item.productId && ids.has(item.productId)));
  } else {
    const codes = new Map(items.flatMap((item, index) => item.code ? [[codeKey(item), index] as const] : []));
    const ids = new Map(items.flatMap((item, index) => item.productId ? [[item.productId, index] as const] : []));
    for (const candidate of action.items) {
      let index = (candidate.productId ? ids.get(candidate.productId) : undefined) ?? codes.get(codeKey(candidate));
      if (index === undefined) { index = items.length; items.push(candidate); }
      else if (candidate.productId) items[index] = { ...items[index], productId: candidate.productId };
      if (candidate.code) codes.set(codeKey(candidate), index);
      if (candidate.productId) ids.set(candidate.productId, index);
    }
  }
  if (items.length > SELECTION_MAX_BARCODES) return { ...state, error: `La sélection dépasserait ${SELECTION_MAX_BARCODES.toLocaleString("fr-FR")} références. Affinez les filtres. Aucun nouvel article n’a été épinglé.` };
  if (items.filter(item => !item.code).length > SELECTION_MAX_MEMBERS) return { ...state, error: `La sélection accepte au plus ${SELECTION_MAX_MEMBERS} produits sans code-barres. Aucun nouvel article n’a été épinglé.` };
  return { ...state, items, error: "", name: state.name || (items.length ? action.suggestedName.trim() || items[0].name || "Ma sélection" : "").slice(0, 100) };
}

/** Keep the exact selection, without creating one product record (and one request) per OFF hit. */
export function selectionForBasket(items: SearchCandidate[], name: string, basket: BasketItem[]): BasketSelection {
  const barcodes = items.filter(item => item.code).map(item => item.code);
  const include = items.filter(item => !item.code && item.productId).map(item => ({ product: item.productId! }));
  return { kind: "selection", name: unusedSelectionName(name, basket), include, ...(barcodes.length ? { barcodes } : {}) };
}

/** Basket selection keys use their name. Never silently replace or discard an existing line. */
export function unusedSelectionName(name: string, basket: BasketItem[]): string {
  const taken = new Set(basket.filter(item => "kind" in item && item.kind === "selection").map(item => (item as BasketSelection).name.toLocaleLowerCase("fr")));
  const base = name.trim().slice(0, 100);
  let result = base, number = 2;
  while (taken.has(result.toLocaleLowerCase("fr"))) {
    const suffix = ` (${number++})`;
    result = base.slice(0, 100 - suffix.length) + suffix;
  }
  return result;
}
