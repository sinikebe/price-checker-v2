import type { BasketGroup, BasketItem, BasketProduct, BasketScope, BasketSelection, SelectionMember } from "./v2-basket-storage";
import type { BasketPrice, CompareMode, StoreSaving, UnitInfo } from "./v2-basket-comparison";
import type { BaseUnit } from "./v2-basket-quantity";

export type Category = { name: string; department: string; family: string; comparison_scope: string | null };

const channelNames: Record<BasketPrice["sales_channel"], string> = {
  in_store: "En magasin", drive: "Drive", delivery: "Livraison",
};
const euroFormat = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
/** An amount in cents, in euros the French way ("1,50 €"). */
export const money = (cents: number) => euroFormat.format(cents / 100);
/** An amount in euros: a number, or a decimal string from the API ("1.50"). */
export const euros = (value: number | string) => euroFormat.format(Number(value));
export const productName = (product: BasketProduct) => [product.data.brand, product.data.name].filter(Boolean).join(" ");
export const itemName = (item: BasketItem) => "kind" in item ? item.name : productName(item);
export const itemKind = (item: BasketItem) => !("kind" in item) ? "Produit" : item.kind === "group" ? "Groupe comparable"
  : item.kind === "text" ? "Texte libre" : item.kind === "selection" ? "Sélection" : "Ensemble";

const memberLevel = (member: SelectionMember) => member.product !== undefined ? "produit" : member.group !== undefined ? "groupe"
  : member.scope !== undefined ? "ensemble" : member.family !== undefined ? "famille" : "rayon";
const memberName = (member: SelectionMember) => member.product !== undefined ? `n° ${member.product}`
  : member.group ?? member.scope ?? member.family ?? member.department ?? "";
const members = (list: readonly SelectionMember[]) => list.map(member => `${memberName(member)} (${memberLevel(member)})`).join(", ");
/** What a selection holds, in one line: "Jus de fruits (famille) · sauf Nectar de pomme (groupe) · avec « bio »". */
export function selectionSummary(item: BasketSelection): string {
  return [members(item.include), item.barcodes?.length ? `${item.barcodes.length} références sélectionnées par code-barres` : null, item.exclude?.length ? "sauf " + members(item.exclude) : null,
    item.words?.length ? "avec " + item.words.map(word => `« ${word} »`).join(", ") : null].filter(Boolean).join(" · ");
}
const fold = (value: string) => value.toLocaleLowerCase("fr");

export function itemHref(item: BasketItem) {
  if (!("kind" in item)) return "/v2/produits/" + item.id;
  if (item.kind === "group") return "/v2/categories/" + encodeURIComponent(item.name);
  // Free text: what the catalogue has under these words.
  if (item.kind === "text") return "/v2/produits?" + new URLSearchParams({ q: item.name });
  // A selection: its first part in the catalogue.
  if (item.kind === "selection") {
    const first = item.include[0];
    if (!first) return "/v2/produits?" + new URLSearchParams({ q: item.name });
    if (first.product !== undefined) return "/v2/produits/" + first.product;
    if (first.group !== undefined) return "/v2/categories/" + encodeURIComponent(first.group);
    if (first.department && first.family && first.scope) return "/v2/produits?" + new URLSearchParams({ rayon: first.department, famille: first.family, ensemble: first.scope });
    if (first.department && (first.family || !first.scope)) return "/v2/produits?" + new URLSearchParams({ rayon: first.department, ...(first.family ? { famille: first.family } : {}) });
    return "/v2/produits?" + new URLSearchParams({ q: first.scope ?? first.family ?? item.name });
  }
  return "/v2/produits?" + new URLSearchParams({ rayon: item.department, famille: item.family, ensemble: item.name });
}

/**
 * The other groups or ensembles an article may be compared as, when it belongs to a comparison scope: the
 * ensemble first, then its groups in the catalogue's order. The categories are indexed once, so a list of
 * articles is answered without scanning every category for each of them.
 */
export function alternativesIndex(categories: readonly Category[]): (item: BasketItem) => (BasketGroup | BasketScope)[] {
  const scopeKey = (department: string, family: string, scope: string) => JSON.stringify([fold(department), fold(family), fold(scope)]);
  const byName = new Map<string, Category>();
  const byScope = new Map<string, Category[]>();
  for (const category of categories) {
    // The first category of a name wins, as a search through the list would find it.
    if (!byName.has(fold(category.name))) byName.set(fold(category.name), category);
    const key = scopeKey(category.department, category.family, category.comparison_scope ?? "");
    const members = byScope.get(key);
    if (members) members.push(category); else byScope.set(key, [category]);
  }
  return item => {
    if (!("kind" in item) || item.kind === "text" || item.kind === "selection") return [];
    const group = item.kind === "group" ? byName.get(fold(item.name)) : null;
    if (item.kind === "group" && !group?.comparison_scope) return [];
    const location = item.kind === "scope" ? item : group!;
    const scope = item.kind === "scope" ? item.name : group!.comparison_scope!;
    const members = byScope.get(scopeKey(location.department, location.family, scope)) ?? [];
    if (!members.length) return [];
    return [
      { kind: "scope", name: scope, department: location.department, family: location.family },
      ...members.map(category => ({ kind: "group" as const, name: category.name })),
    ];
  };
}
/** The comparison choices of one article (see alternativesIndex, for several). */
export const alternatives = (item: BasketItem, categories: readonly Category[]) => alternativesIndex(categories)(item);

export const shortDate = (value: string) => new Date(value + "T12:00:00").toLocaleDateString("fr-FR", {
  day: "numeric", month: "short", year: "numeric",
});
export function fetchedLabel(value: string): string {
  const moment = new Date(value);
  return Number.isNaN(moment.getTime()) ? "" : moment.toLocaleString("fr-FR", {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  });
}
export function freshness(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  const now = new Date();
  const age = Math.max(0, Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
    - Date.UTC(year, month - 1, day)) / 86400000));
  if (!Number.isFinite(age)) return { code: "old", label: "Date à vérifier" };
  if (age <= 30) return { code: "recent", label: "Récent" };
  if (age <= 90) return { code: "aging", label: "À vérifier" };
  return { code: "old", label: "Ancien" };
}
export function storeName(row: BasketPrice) {
  if (row.online) return [row.store_name, "En ligne", channelNames[row.sales_channel]].join(" · ");
  return [row.store_name, row.city, row.postal_code, channelNames[row.sales_channel]].filter(Boolean).join(" · ");
}

/** The title of a basket's results, from its settings. */
export function comparisonTitle(mode: CompareMode, advanced: boolean): string {
  return mode === "unit" ? advanced ? "Estimation des achats au meilleur prix à l’unité" : "Meilleur prix à l’unité"
    : advanced ? "Estimation des achats" : "Meilleur prix";
}

/** Stores listed at first, and added by each "see more". */
export const FIRST_STORES = 2;
export const MORE_STORES = 5;

const amount = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 });
/** What a unit price is quoted per: kilogram for grams, litre for millilitres, a piece. */
export const unitName = (unit: BaseUnit): string => unit === "g" ? "kg" : unit === "ml" ? "L" : "pièce";
/** "2,40 € / kg": the price per kilogram, litre or piece of a choice. */
export function unitPriceText(unit: UnitInfo): string {
  const scale = unit.unit === "piece" ? 1 : 1000;
  return `${money(unit.perUnitCents * scale)} / ${unitName(unit.unit)}`;
}
/** What stays unused once the need is covered, or null when it is negligible. */
export function surplusText(unit: UnitInfo): string | null {
  const { surplus } = unit;
  if (unit.unit === "piece") return surplus >= 0.5 ? `Reste après vos besoins : ${amount.format(surplus)} pièce${surplus >= 1.5 ? "s" : ""}` : null;
  if (surplus < 1) return null;
  const big = surplus >= 1000;
  return `Reste après vos besoins : ${amount.format(big ? surplus / 1000 : surplus)} ${unit.unit === "g" ? (big ? "kg" : "g") : (big ? "L" : "ml")}`;
}

/**
 * What a store of the split brings, in words: the extra spending without it (the extra value of the needed
 * amounts, when comparing per unit), or why it cannot be compared. `totalCents` is the total on that basis.
 */
export function savingText(saving: StoreSaving, totalCents: number, singleStore: boolean, mode: CompareMode = "price"): { kind: "saving" | "none" | "only"; text: string } {
  if (saving.unpriced > 0) {
    const articles = singleStore ? "ce panier" : `${saving.unpriced} article${saving.unpriced > 1 ? "s" : ""}`;
    const rest = saving.extraCents > 0 ? ` · économie sur les autres articles : ${money(saving.extraCents)}` : "";
    return { kind: "only", text: `Seul magasin avec un prix pour ${articles}${rest}` };
  }
  if (saving.extraCents <= 0) return { kind: "none", text: mode === "unit" ? "Aucune économie : le même prix à l’unité existe ailleurs" : "Aucune économie : les mêmes prix existent ailleurs" };
  const percent = Math.max(1, Math.round(100 * saving.extraCents / (totalCents + saving.extraCents)));
  return { kind: "saving", text: mode === "unit"
    ? `Économie à l’unité : ${money(saving.extraCents)} sur la quantité utile (${percent} %)`
    : `Économie grâce à ce magasin : ${money(saving.extraCents)} (${percent} %)` };
}

/** What putting back a store left out of the split would bring, in words. */
export function reactivationText(gain: StoreSaving, mode: CompareMode = "price"): { kind: "saving" | "none" | "only"; text: string } {
  if (gain.unpriced > 0) {
    const rest = gain.extraCents > 0 ? ` · ${money(gain.extraCents)} de moins sur les autres` : "";
    return { kind: "only", text: `Seul magasin avec un prix pour ${gain.unpriced} article${gain.unpriced > 1 ? "s" : ""}${rest}` };
  }
  if (gain.extraCents <= 0) return { kind: "none", text: "Le réactiver ne ferait rien gagner" };
  return { kind: "saving", text: mode === "unit"
    ? `Le réactiver ferait gagner ${money(gain.extraCents)} sur la quantité utile`
    : `Le réactiver ferait gagner ${money(gain.extraCents)}` };
}

