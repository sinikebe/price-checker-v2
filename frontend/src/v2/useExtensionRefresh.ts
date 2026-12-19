import { createContext, useEffect, useRef, useState } from "react";
import { useV2Basket } from "./V2BasketContext";
import { readBasketDefaultStores } from "./v2-basket-default-stores";
import { activeBasketUser } from "./v2-basket-storage";
import { collectPrices } from "./v2-extension-bridge";
import { basketBatches } from "./v2-connector-refresh";
import { useOnline } from "./useOnline";

export const ExtensionContext = createContext<{ status: string; chooseStores: (ids: number[]) => void }>({
  status: "", chooseStores: () => undefined,
});

type Work = { controller: AbortController; selection: Set<string>; finished: Promise<void> };

/** Watch explicit basket lines across navigation. A new addition can wait for an in-flight batch.
 * Removing a line, changing stores or switching account cancels work that is no longer wanted. */
export function useExtensionRefresh(userId: number | null, siteStores?: number[]) {
  const { items, shared } = useV2Basket();
  const online = useOnline();
  const [status, report] = useState("");
  const [chosen, chooseStores] = useState(() => readBasketDefaultStores().map(store => store.id));
  const pending = useRef<Work | null>(null);
  const selection = JSON.stringify(userId && online ? basketBatches(
    items, siteStores ?? chosen, shared.lines, siteStores ?? shared.settings.filters.storeIds) : []);
  useEffect(() => () => { pending.current?.controller.abort(); }, [userId]);
  useEffect(() => {
    const batches: ReturnType<typeof basketBatches> = JSON.parse(selection);
    const pairs = new Set(batches.flatMap(batch =>
      batch.product_ids.flatMap(id => batch.store_ids.map(store => id + "/" + store))));
    const previous = pending.current;
    if (previous && [...previous.selection].some(key => !pairs.has(key))) previous.controller.abort();
    let live = true;
    const start = async () => {
      if (previous) await previous.finished;
      if (!live) return;
      report("");
      if (!pairs.size || !userId || activeBasketUser() !== userId) return;
      const controller = new AbortController();
      const finished = collectPrices(batches, controller.signal, text => {
        if (!controller.signal.aborted) report(text);
      }).catch(() => { if (!controller.signal.aborted) report("Relevés du navigateur indisponibles."); });
      pending.current = { controller, selection: pairs, finished };
      await finished;
      if (pending.current?.controller === controller) pending.current = null;
    };
    const timer = window.setTimeout(() => { void start(); }, 350);
    return () => { live = false; window.clearTimeout(timer); };
  }, [selection, userId]);
  return { status, chooseStores };
}
