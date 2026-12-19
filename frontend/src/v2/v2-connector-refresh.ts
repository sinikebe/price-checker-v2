import type { SharedLine } from "./v2-shared-basket";
import type { BasketItem } from "./v2-basket-storage";

export type InstalledConnector = { id: string; name: string; enabled: boolean; type?: string };
let installed: Promise<InstalledConnector[]> | null = null;
let fetchedAt = 0;


/** Legacy server connectors only, for the administrator's read-only queue display. */
export async function enabledConnectors(): Promise<InstalledConnector[]> {
  if (!installed || Date.now() - fetchedAt > 30_000) {
    fetchedAt = Date.now();
    installed = fetch("/api/v2/connector-stores/versions", { cache: "no-store" })
    .then(response => response.ok ? response.json() : { connectors: [] })
    .then((result: { connectors: InstalledConnector[] }) => result.connectors.filter(item => item.enabled && item.type !== "extension"))
    .catch(() => { installed = null; return []; });
  }
  return installed;
}

/** Drops the shared list after an administrator changed a connector: the next page asks again at once. */
export function forgetEnabledConnectors(): void {
  installed = null;
}

/** Explicit lines only. Never expand a group, free text, another member's line, or a town. */
export function basketBatches(items: readonly BasketItem[], stores: number[], lines: readonly SharedLine[], sharedStores: number[]) {
  const personal = items.flatMap(item => !("kind" in item) && !item.disabled ? [item.id] : []);
  const shared = lines.flatMap(line => line.mine && !line.disabled && line.kind === "product" && line.product
    ? [line.product.id] : []);
  const valid = (values: number[]) => [...new Set(values)].filter(id => Number.isSafeInteger(id) && id > 0);
  return [[personal, stores], [shared, sharedStores]].map(([products, shops]) => ({
    product_ids: valid(products), store_ids: valid(shops),
  })).filter(batch => batch.product_ids.length && batch.store_ids.length);
}
