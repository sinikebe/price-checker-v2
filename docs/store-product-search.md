# Recherche de produits par extension — prototype local

La recherche du catalogue ne lance plus de recherche textuelle Open Food Facts.
Le catalogue Price Checker reste disponible. Un panneau distinct utilise les capacités
de recherche annoncées par les extensions détectées dans le navigateur de l'utilisateur.

La saisie ne déclenche pas de requête à une enseigne. L'utilisateur choisit un contexte
et clique sur « Chercher dans ce magasin ». Les résultats affichent nom, EAN, marque,
conditionnement, prix et libellé de prix unitaire lorsque le site les fournit.
Les références sélectionnées restent épinglées entre les recherches et les magasins ;
un même EAN/GTIN n'entre qu'une fois dans le groupe temporaire du panier.

## Protocole de lecture

- `pong.search = {version: 1, targets: [{adapter, store_key, label, product_origin, channel}]}`.
- Canaux : `drive`, `delivery`, `in_store`, ou `session` pour le contexte courant du site.
- Requête `search` : identité du connecteur et de la révision, identifiant de tâche,
  `adapter`, `storeHint`, `query` (2 à 100 caractères). Aucune URL donnée par la page.
- Réponse terminale `search-results` : `context` (`name`, `channel`, `verified`,
  `store_key` lorsque confirmé), `items`, `partial`, `skipped`.
  Métadonnées facultatives de contexte : `channel_verified`, `store_url` (même
  origine que celle des produits), `identification` (`store_url` ou `preparation_label`).
  Une identité vérifiée exige une clé magasin et un canal précis. Un simple nom
  de préparateur reste non vérifié, sans clé magasin inventée ; l'interface le
  distingue explicitement d'un magasin identifié par son lien officiel.
- Chaque item contient `ean`, `name`, `brand`, `quantity`, `url`, `available`,
  `price` (EUR ou null), `unit_price_label` (texte du site ou vide).
- Au plus 100 résultats par réponse. L'origine, l'identité, la révision et la tâche
  doivent correspondre. Les liens restent sur l'origine de produits annoncée.
- Un contexte fixe exige le même magasin et le même canal. Un contexte de session
  non confirmé est affiché comme tel, sans attribution à un magasin Price Checker.
- `aborted` signale refus, erreur ou annulation. Aucun repli vers OFF, aucun nouvel
  essai automatique après un refus. Le site peut signaler une couverture partielle.

Les adaptateurs, URL et parseurs restent dans le dépôt privé des connecteurs.
Une ancienne extension de relevés par EAN n'annonce pas cette capacité et n'est
donc pas présentée comme capable de chercher des noms de produits.

## Limites du prototype

Cette recherche est en lecture seule : pas de création automatique de fiches ni de
relevés. Le groupe temporaire conserve les EAN ; le calcul du panier continue
d'utiliser les prix disponibles dans Price Checker. Les offres lues ici ne sont
pas encore importées dans ce calcul.

Les marques filtrent uniquement les résultats reçus. Une réponse partielle est
signalée et n'est jamais présentée comme tous les produits du magasin. La sélection
en masse concerne les références disponibles affichées, pas un catalogue distant.
Les catégories et le regroupement de formats attendent des informations suffisamment
fiables des adaptateurs. Les fiches nutritionnelles existantes ne sont pas modifiées.
