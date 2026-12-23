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
  Capacités facultatives : `selection: "saved_store"` et `resolve_products: true`.
  La première décline la cible pour les magasins cochés dans les paramètres locaux
  du compte courant, avec même adaptateur, origine et canal. Identités acceptées :
  `store_id`, ou `delivery_area` pour une destination de livraison.
  La requête transmet leur clé et leur adresse publique, jamais l'adresse personnelle
  utilisée pour les chercher. Une modification des paramètres dans un autre onglet
  annule la lecture en cours et renouvelle les choix ; les résultats restent masqués
  pendant cette nouvelle détection. Des paramètres illisibles n'empêchent pas d'utiliser
  les autres cibles. Le libellé de chaque choix contient son mode et son adresse.
- Canaux : `drive`, `delivery`, `in_store`, ou `session` pour le contexte courant du site.
- Requête `search` : identité du connecteur et de la révision, identifiant de tâche,
  `adapter`, `storeHint`, `query` (2 à 100 caractères). Une cible de paramètres reçoit
  aussi `channel` et `store: {name, address, delivery_area?}`. Pour une livraison,
  `delivery_area` contient seulement `city` et `postcode`, jamais une adresse personnelle.
  Aucune URL de recherche donnée par la page.
- Réponse terminale `search-results` : `context` (`name`, `channel`, `verified`,
  `store_key` lorsque confirmé), `items`, `partial`, `skipped`.
  Métadonnées facultatives de contexte : `channel_verified`, `store_url` (même
  origine que celle des produits), `identification` (`store_url`, `store_id`, `preparation_label` ou `delivery_area`).
  Une identité vérifiée exige une clé magasin et un canal précis. Un simple nom
  de préparateur reste non vérifié, sans clé magasin inventée ; l'interface le
  distingue explicitement d'un magasin identifié par son lien officiel.
- Une destination `delivery_area` conserve `verified: false` (aucun magasin physique
  identifié), exige `channel: "delivery"` et `channel_verified: true`, la clé de
  destination attendue et les mêmes ville/code postal que dans les paramètres.
  Elle est refusée si le choix enregistré est un magasin physique.
  Aucun lien de magasin n'est accepté. L'affichage indique « Destination de livraison ».
  Les sources et résultats sont séparés par enseigne, canal et clé ; changer de
  source masque immédiatement les offres précédentes. Aucun prix Drive ne sert de repli.
- Chaque item contient `ean`, `name`, `brand`, `quantity`, `url`, `available`,
  `price` (EUR ou null), `unit_price_label` (texte du site ou vide).
- Si `resolve_products` est annoncé, un item peut avoir un `ean` vide et une
  `reference` marchande. Le cocher déclenche `resolve-product` avec cette référence
  et son `product_url`, issu du résultat précédent. La réponse doit confirmer le
  même produit, le même lien, le même magasin et un EAN valide avant l'épinglage.
  La recherche initiale ne charge pas toutes les fiches produit. Une sélection
  groupée les lit séquentiellement, avec annulation possible et un maximum de cinq
  fiches par clic. Un nouveau clic poursuit avec les références encore inconnues.
  Les références ayant déjà un EAN sont épinglées directement, sans cette limite.
  Une fiche inexploitable (`missing_ean`, `wrong_product`, `product_unavailable`,
  `invalid_result`) est signalée sur sa ligne et le lot continue. Un refus du site ou
  un contexte différent arrête le lot, qui reprendra à la même fiche. Toute autre
  raison (`not_ready`, délai dépassé…) l'arrête aussi, mais reste sur la ligne : les
  clics suivants passent aux autres fiches, « Réessayer cette fiche » relance celle-ci.
- Une fiche ambiguë peut renvoyer `ean_options` (2 à 20 GTIN valides et distincts)
  avec un `ean` vide. L'interface propose une case par EAN ; elle n'en choisit aucun
  automatiquement. Une référence interne ne peut pas devenir un code-barres.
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
