import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { saveBlob } from "./v2-download";
import { activeExtensions, extensionBundle, type Connector } from "./v2-extension-files";
import { detectExtensions, type BrowserConnector } from "./v2-extension-bridge";

export default function V2ExtensionDownload({ active }: { active: boolean }) {
  const [items, setItems] = useState<Connector[]>([]);
  const [installed, setInstalled] = useState<BrowserConnector[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!active) return;
    let live = true;
    void Promise.all([activeExtensions(), detectExtensions()]).then(([list, browsers]) => {
      if (live) { setItems(list); setInstalled(browsers); setError(""); }
    }).catch(() => { if (live) setError("Impossible de charger la liste des extensions."); });
    return () => { live = false; };
  }, [active]);

  async function download(connector: Connector) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const [{ makeZip }, files] = await Promise.all([import("./v2-zip"), extensionBundle(connector, window.location.origin)]);
      const encoder = new TextEncoder();
      const zip = makeZip(files.map(file => ({ name: file.name, data: encoder.encode(file.text) })));
      saveBlob(new Blob([zip.buffer as ArrayBuffer], { type: "application/zip" }), connector.id + "-" + connector.version + ".zip");
    } catch {
      setError("L’archive n’a pas pu être préparée. Actualisez la page et réessayez.");
    } finally { setBusy(false); }
  }
  if (!items.length && !error) return null;
  return <section className="v2-settings-card v2-extension-download" aria-labelledby="v2-extension-heading">
    <h2 id="v2-extension-heading">Relevés par le navigateur</h2>
    <p>Après installation, votre navigateur cherche les prix manquants de vos articles dans les magasins choisis et partage les relevés avec cette instance. Certaines enseignes utilisent le magasin actif dans votre session.</p>
    {items.map(item => {
      const copy = installed.find(ext => ext.connector_id === item.id);
      return <div key={item.id}>
        <h3>{item.name} · v{item.version}</h3>
        {copy && <p>{copy.version === item.version && copy.revision === item.revision ? "Extension détectée" : "Mise à jour nécessaire"} · v{copy.version} (minimum v{item.minimum_version})</p>}
        <button type="button" className="v2-button v2-button-secondary" disabled={busy} onClick={() => void download(item)}>
          {busy ? "Préparation…" : "Télécharger l’extension"}</button>
      </div>;
    })}
    {items.length > 0 && <ol className="v2-extension-steps">
      <li>Décompressez l’archive dans un dossier permanent.</li>
      <li>Dans Chrome, Edge ou Brave, ouvrez la page des extensions et activez le mode développeur.</li>
      <li>Choisissez « Charger l’extension non empaquetée », sélectionnez le dossier, puis rechargez ce site.</li>
      <li><Link to="/v2/parametres/compte">Choisissez vos magasins</Link> dans le filtre du compte, puis ajoutez un article au panier.</li>
      <li>Pour une mise à jour, remplacez les fichiers du dossier et rechargez l’extension et ce site.</li>
    </ol>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
