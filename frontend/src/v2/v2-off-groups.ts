import type { OffSearchProduct } from "./v2-off-search";

export type OffFormat = { dimension: "g" | "ml"; count: number; each: number; total: number; key: string };
export type OffResultGroup = {
  id: string; name: string; products: OffSearchProduct[]; formats: string[]; reason: string | null;
};
type Agreement = { denomination: string; ingredients: string; nutrition: [string, number][];
  labels: string[] | null; allergens: string[] | null; traces: string[] | null };
type Inspected = { key?: string; family?: string; name?: string; format?: OffFormat; details?: Agreement; reason: string | null };
const normalized = (value: string) => value.normalize("NFKC").toLocaleLowerCase("fr").replace(/[’‘]/g, "'")
  .replace(/\s+/g, " ").trim().replace(/[.;]+$/, "");
const brandKey = (value: string) => normalized(value.replace(/^[a-z]{2}:/i, "").replace(/-/g, " "))
  .normalize("NFD").replace(/\p{M}/gu, "");
const sortedTags = (tags: string[] | null) => tags === null ? null : [...new Set(tags.map(normalized))].sort();
const coreNutrients = ["fat_100g", "saturated-fat_100g", "carbohydrates_100g", "sugars_100g", "proteins_100g", "salt_100g"];

/** No density, count or drained-weight guesses: ambiguous package descriptions stay separate. */
export function offFormat(quantity: string): OffFormat | null {
  const match = quantity.normalize("NFKC").trim().match(/^(?:(\d+)\s*[x×*]\s*)?(\d+(?:[.,]\d+)?)\s*(kg|mg|g|ml|cl|l)(?:\s*[e℮])?\.?$/i);
  if (!match) return null;
  const count = match[1] ? Number(match[1]) : 1, unit = match[3].toLowerCase();
  const scale = ({ kg: 1000, g: 1, mg: .001, l: 1000, cl: 10, ml: 1 } as Record<string, number>)[unit];
  const each = Number((Number(match[2].replace(",", ".")) * scale).toFixed(6));
  const total = Number((each * count).toFixed(6));
  if (!Number.isSafeInteger(count) || count <= 0 || !Number.isFinite(total) || total <= 0) return null;
  const dimension = ["kg", "g", "mg"].includes(unit) ? "g" : "ml";
  return { dimension, count, each, total, key: `${dimension}:${count}:${each}` };
}

/** Strip a trailing package quantity only when the structured quantity confirms it exactly. */
function identityName(value: string, format: OffFormat): { name: string; consistent: boolean } {
  const match = value.match(/(?:\s+|\s*[-–(]\s*)((?:\d+\s*[x×*]\s*)?\d+(?:[.,]\d+)?\s*(?:kg|mg|g|ml|cl|l)(?:\s*[e℮])?)\s*\)?\.?$/i);
  if (!match) return { name: value.trim(), consistent: true };
  const titleFormat = offFormat(match[1]);
  if (!titleFormat || titleFormat.key !== format.key) return { name: value.trim(), consistent: false };
  return { name: value.slice(0, match.index).trim().replace(/[\s\-–(]+$/, ""), consistent: true };
}

function inspect(product: OffSearchProduct): Inspected {
  const format = offFormat(product.quantity), data = product.comparison;
  const brands = [...new Set(product.brandKeys.map(brandKey).filter(Boolean))].sort();
  if (!format) return { reason: "Conditionnement absent ou ambigu." };
  const name = identityName(data?.productName || product.name, format), generic = identityName(product.genericName, format);
  if (!name.consistent || !generic.consistent) return { reason: "La quantité du nom contredit le conditionnement." };
  let title = normalized(name.name);
  // A brand repeated at the start of the title is identification, not a flavour or a recipe.
  for (const brand of [...brands].sort((a, b) => b.length - a.length)) {
    if (title.startsWith(brand + " ")) { title = title.slice(brand.length).trim(); break; }
  }
  if (!title || !brands.length || !data?.productName) return { reason: "Nom ou marque insuffisamment renseigné." };
  const family = JSON.stringify([brands, title, format.dimension]);
  const base = { family, name: name.name, format };
  if (!data.ingredients.trim()) return { ...base, reason: "Composition manquante : référence gardée séparée." };
  if (!coreNutrients.every(key => Number.isFinite(data.nutrition[key]))
    || !["energy-kcal_100g", "energy-kj_100g"].some(key => Number.isFinite(data.nutrition[key])))
    return { ...base, reason: "Nutrition incomplète : référence gardée séparée." };
  const details = {
    denomination: normalized(generic.name),
    // Keep percentages, ingredient order and punctuation; only presentation spacing/emphasis changes.
    ingredients: normalized(data.ingredients).replace(/_/g, "").replace(/\s*([,;:()%])\s*/g, "$1"),
    nutrition: Object.entries(data.nutrition).sort(([a], [b]) => a.localeCompare(b)),
    labels: sortedTags(data.labels), allergens: sortedTags(data.allergens), traces: sortedTags(data.traces),
  };
  return { ...base, details, key: JSON.stringify([family, details]), reason: null };
}

/** Display groups only. No fuzzy similarity, persistence, EAN merge or pairwise wildcard matching. */
export function groupOffResults(products: OffSearchProduct[]): OffResultGroup[] {
  const entries = products.map(product => ({ product, facts: inspect(product) }));
  const buckets = new Map<string, typeof entries>();
  for (const entry of entries) {
    const key = entry.facts.key ?? `ean:${entry.product.code}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(entry); else buckets.set(key, [entry]);
  }
  return [...buckets.values()].map(bucket => {
    const head = bucket[0], facts = head.facts;
    const sorted = [...bucket].sort((a, b) => (a.facts.format?.total ?? 0) - (b.facts.format?.total ?? 0)
      || (a.facts.format?.count ?? 1) - (b.facts.format?.count ?? 1) || a.product.code.localeCompare(b.product.code));
    const formats = new Map(sorted.map(item => [item.facts.format?.key ?? item.product.code, item.product.quantity]));
    let reason = facts.reason ?? null;
    if (bucket.length === 1 && !reason && facts.family) {
      const peer = entries.find(entry => entry !== head && entry.facts.family === facts.family);
      if (peer) {
        const a = facts.details, b = peer.facts.details;
        reason = !a || !b ? "Les autres références similaires sont incomplètes."
          : a.ingredients !== b.ingredients ? "Textes d’ingrédients différents dans OFF."
          : JSON.stringify(a.nutrition) !== JSON.stringify(b.nutrition) ? "Valeurs nutritionnelles OFF différentes ou incomplètes."
          : "Dénomination, labels ou allergènes différents ou incomplets.";
      }
    }
    return { id: head.product.code, name: facts.name || head.product.name,
      products: sorted.map(entry => entry.product), formats: [...formats.values()], reason: bucket.length > 1 ? null : reason };
  });
}
