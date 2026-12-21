/** The website only handles the connector protocol. Retailer URLs and parsers belong in the package. */
export type BrowserConnector = { connector_id: string; version: string; revision: string; search?: unknown; store_locator?: unknown };
export type Plan = {
  adapter: string; store_id: number; store_key: string; name: string;
  items: { product_id: number; ean: string; lease: string }[];
};
type Batch = { product_ids: number[]; store_ids: number[] };
type Progress = { product_id: number; ean: string; outcome: string; price?: number; available?: boolean; store_key?: string; currency?: string };

/** Capabilities are browser-only metadata, not fields of the backend's strict request schema. */
const identity = ({ connector_id, version, revision }: BrowserConnector) => ({ connector_id, version, revision });

function fromExtension(event: MessageEvent, id: string) {
  return event.source === window && event.origin === window.location.origin &&
    event.data?.source === "pc-ext" && event.data.id === id;
}

export function detectExtensions(timeoutMs = 400): Promise<BrowserConnector[]> {
  const id = "ping-" + crypto.randomUUID();
  return new Promise(resolve => {
    const found = new Map<string, BrowserConnector>();
    const listen = (event: MessageEvent) => {
      if (!fromExtension(event, id) || event.data.type !== "pong") return;
      const { connector_id, version, revision } = event.data;
      if (typeof connector_id !== "string" || !/^[a-z][a-z0-9_-]{1,63}$/.test(connector_id)
        || typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)
        || typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision)) return;
      found.set(connector_id + revision, { connector_id, version, revision,
        ...(event.data.search ? { search: event.data.search } : {}),
        ...(event.data.store_locator ? { store_locator: event.data.store_locator } : {}) });
    };
    window.addEventListener("message", listen);
    window.setTimeout(() => { window.removeEventListener("message", listen); resolve([...found.values()]); }, timeoutMs);
    window.postMessage({ source: "pc-app", type: "ping", id }, window.location.origin);
  });
}

async function call<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/v2/extension/" + path, { method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  if (!response.ok) throw new Error(response.status === 409 ? "inactive" : response.status === 429 ? "limit" : "http");
  return response.json();
}

/** Reservations stay on the page. A reading can only complete the matching planned item. */
export function jobMessage(id: string, connector: BrowserConnector, plan: Plan) {
  return { source: "pc-app", type: "refresh", id, ...identity(connector), adapter: plan.adapter, storeHint: plan.store_key,
    items: plan.items.map(({ product_id, ean }) => ({ product_id, ean })) };
}

export function readingBody(plan: Plan, item: Progress) {
  const wanted = plan.items.find(row => row.product_id === item?.product_id && row.ean === item.ean);
  if (!wanted || item.outcome !== "price" || item.store_key !== plan.store_key || item.currency !== "EUR" ||
      typeof item.available !== "boolean" || typeof item.price !== "number" || !(item.price > 0 && item.price < 10000)) return null;
  return { ...wanted, store_id: plan.store_id, store_key: item.store_key, price: item.price,
    currency: item.currency, available: item.available };
}

export async function runJob(connector: BrowserConnector, plan: Plan, signal: AbortSignal) {
  const id = "job-" + crypto.randomUUID();
  const writes = new Map<number, Promise<boolean>>();
  const reason = await new Promise<string>(resolve => {
    const finish = (reason: string) => {
      window.removeEventListener("message", listen);
      window.clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      resolve(reason);
    };
    const cancel = () => {
      window.postMessage({ source: "pc-app", type: "cancel", id, ...identity(connector) }, window.location.origin);
      finish("cancelled");
    };
    const listen = (event: MessageEvent) => {
      if (!fromExtension(event, id) || event.data.connector_id !== connector.connector_id) return;
      const message = event.data;
      if (message.type === "done") finish("");
      if (message.type === "aborted") finish(message.reason || "aborted");
      if (message.type !== "progress") return;
      const body = readingBody(plan, message.item);
      if (!body || writes.has(body.product_id)) return;
      writes.set(body.product_id, call<{ saved: boolean }>("readings", { ...identity(connector), ...body })
        .then(result => result.saved).catch(() => false));
    };
    const timer = window.setTimeout(cancel, 270000);
    if (signal.aborted) { cancel(); return; }
    signal.addEventListener("abort", cancel, { once: true });
    window.addEventListener("message", listen);
    window.postMessage(jobMessage(id, connector, plan), window.location.origin);
  });
  const saved = (await Promise.all(writes.values())).filter(Boolean).length;
  if (reason === "cancelled" || reason === "busy") {
    await call("release", { leases: plan.items.map(item => item.lease) }).catch(() => undefined);
  }
  return { reason, saved };
}

export async function collectPrices(batches: Batch[], signal: AbortSignal, report: (text: string) => void) {
  if (!batches.some(batch => batch.product_ids.length && batch.store_ids.length)) return;
  const connectors = await detectExtensions();
  if (!connectors.length) {
    const { activeExtensions } = await import("./v2-extension-files");
    if ((await activeExtensions()).length && !signal.aborted)
      report("Pour relever automatiquement les prix manquants, installez l’extension dans les paramètres généraux.");
    return;
  }
  let saved = 0, missing = 0;
  let problem = "";
  for (const connector of connectors) {
    const stopped = new Set<number>();
    try {
      for (const batch of batches) {
        for (let p = 0; p < batch.product_ids.length; p += 10) {
          const products = batch.product_ids.slice(p, p + 10);
          for (let s = 0; s < batch.store_ids.length; s += 50) {
            let stores = batch.store_ids.slice(s, s + 50).filter(store => !stopped.has(store));
            while (stores.length && !signal.aborted) {
              const { job } = await call<{ job: Plan | null }>("plan", { ...identity(connector), product_ids: products, store_ids: stores }, signal);
              if (!job || !stores.includes(job.store_id) || job.items.some(row => !products.includes(row.product_id))) break;
              stores = stores.filter(store => store !== job.store_id);
              report("Relevé des prix en cours à " + job.name + "…");
              const result = await runJob(connector, job, signal);
              saved += result.saved;
              missing += job.items.length - result.saved;
              if (result.reason) {
                stopped.add(job.store_id);
                problem = result.reason === "challenge" ? "L’enseigne demande une vérification ou refuse l’accès. Lecture arrêtée."
                  : result.reason === "wrong_store" ? "Le magasin actif sur le site de l’enseigne ne correspond pas à " + job.name + "."
                  : "Lecture interrompue à " + job.name + ".";
              }
            }
          }
        }
      }
    } catch (error) {
      problem = error instanceof Error && error.message === "limit" ? "Plafond de relevés atteint. Réessayez plus tard."
        : error instanceof Error && error.message === "inactive" ? "Extension à mettre à jour dans les paramètres généraux."
        : "L’extension n’a pas pu terminer les relevés.";
    }
  }
  if (!signal.aborted) report([saved ? saved + " prix ajouté" + (saved > 1 ? "s" : "") + " au cache partagé." : "",
    problem || (missing ? "Certains prix n’ont pas pu être confirmés." : "")].filter(Boolean).join(" "));
}
