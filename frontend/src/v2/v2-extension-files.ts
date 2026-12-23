import { instanceManifest } from "./v2-extension-manifest";

export type Connector = { id: string; name: string; version: string; type: string; enabled: boolean; revision: string; minimum_version: string; bookmarklet: boolean };
type Package = { id: string; version: string; revision: string; bridge: string[]; files: Record<string, string> };
export type Bookmarklet = { id: string; version: string; script: string; retailers: { domain: string; name: string; verifiedFixture: boolean }[] };

async function get<T>(path: string): Promise<T> {
  const response = await fetch("/api/v2/connector-stores/" + path, { cache: "no-store", credentials: "same-origin" });
  if (!response.ok) throw new Error("Connecteur indisponible.");
  return response.json();
}

export async function activeExtensions() {
  const result = await get<{ connectors: Connector[] }>("versions");
  return result.connectors.filter(item => item.type === "extension" && item.enabled);
}

export async function bookmarklets() {
  const active = (await activeExtensions()).filter(item => item.bookmarklet);
  return Promise.all(active.map(item => get<Bookmarklet>(encodeURIComponent(item.id) + "/extension?bookmarklet=true")));
}

export async function extensionBundle(connector: Connector, origin: string) {
  const pkg = await get<Package>(encodeURIComponent(connector.id) + "/extension");
  if (pkg.id !== connector.id || pkg.version !== connector.version || pkg.revision !== connector.revision || !/^[a-f0-9]{40}$/.test(pkg.revision))
    throw new Error("Version de l’extension modifiée.");
  const files = Object.entries(pkg.files).map(([name, text]) => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}\.(js|css|html|json)$/.test(name) || name.toLowerCase() === "instance.js")
      throw new Error("Fichier d’extension invalide.");
    return { name, text: name === "manifest.json" ? instanceManifest(text, origin, pkg.bridge) : text };
  });
  // Recent packages read the list of allowed sites, older ones the single `origin`.
  const config = JSON.stringify({ origin, origins: [origin], id: pkg.id, revision: pkg.revision });
  return [...files, { name: "instance.js", text: "globalThis.PriceCheckerInstance = Object.freeze(" + config + ");\n" }];
}
