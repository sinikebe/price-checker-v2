# Mes magasins — préférences locales

La page `/v2/parametres/magasins`, accessible depuis les paramètres et la recherche
de produits, conserve une adresse de départ, un rayon et une sélection de magasins.
Elle fonctionne sans compte. Les personnes connectées ont chacune leur espace local ;
les choix du visiteur ne sont pas repris automatiquement lors d’une connexion.

## Recherche sur le site de l’enseigne (prioritaire)

1. Saisir une adresse et choisir une distance maximale (2, 5, 10 ou 20 km).
2. Dans « Magasins proposés en ligne », lancer la recherche de l’enseigne annoncée
   par l’extension. Les pilotes couvrent les Drives et Drives piétons Carrefour,
   ainsi que les Drives et Click & Collect Auchan.
   Aucune localisation IGN/OSM n’est nécessaire pour ce parcours.
3. Si l’adresse est ambiguë, choisir explicitement l’une des adresses proposées
   par le site. L’extension ne sélectionne jamais arbitrairement une autre rue.
4. Les magasins sélectionnables pour commander sur le site sont affichés par
   distance, avec nom, adresse et type de retrait. Les distances sont celles du
   site ; elles ne sont pas recalculées depuis des coordonnées supposées.
5. Cocher ses magasins. Les choix restent après rechargement et hors rayon.
   Changer de rayon filtre les résultats déjà lus, sans requête supplémentaire.
   Le site peut limiter la liste retournée : les grands rayons ne sont pas garantis
   exhaustifs. Un choix absent des derniers résultats est conservé, mais signalé.

Le bouton ouvre un onglet normal du site, lit le sélecteur puis ferme cet onglet
après succès. Il ne valide aucun changement de magasin, de créneau ou de panier.
La livraison n’est pas déduite de la présence d’un Drive. Une erreur laisse les choix
précédents intacts ; aucun refus du site n’entraîne une nouvelle recherche automatique.

Certaines enseignes recherchent seulement une commune ou un code postal. Leurs
sources annoncent `location_precision: "city"` : l’interface demande alors de
confirmer la commune et précise que la distance ne part pas de l’adresse exacte.
Chaque magasin peut fournir `distance_origin: {label, precision: "city"}`, conservé
avec le choix local et affiché à côté de la distance. La confirmation d’une commune
ne remplace pas l’adresse complète saisie pour les autres enseignes. Effacer l’adresse
retire aussi cette provenance des distances. Aucun calcul de trajet n’est effectué.

L’application publique ne contient que le protocole générique `store_locator`
version 1, annoncé par `pong`. La demande `locate-stores` contient l’adaptateur,
le canal et l’adresse (250 caractères maximum), éventuellement une adresse confirmée.
La réponse `store-locations` contient soit des adresses à confirmer, soit les magasins
et leur provenance. Origine, identifiant de tâche et révision sont contrôlés, ainsi
que les liens de même origine, les distances, le canal et les limites de volume.
Les clés `name_address` sont des identités locales, pas des identifiants marchands.
Aucune association à une fiche OSM ou à un magasin en base n’est inventée.

La sélection et la dernière recherche sont dans `v2:online-stores:<userId>` (ou
`guest`). L’adresse n’est transmise à l’enseigne qu’au clic, via l’extension, sans
envoi à l’API Price Checker. « Effacer l’adresse et les résultats en ligne » conserve
les magasins cochés en supprimant leur adresse de départ et leur distance utilisable.
La session connectée du navigateur est utilisée normalement par le site marchand.

## Annuaire de proximité (complémentaire)

1. Saisir une adresse française et demander sa localisation.
2. Confirmer l’une des adresses proposées. Cette confirmation enregistre l’adresse
   pour l’annuaire. Lancer ensuite explicitement la recherche des magasins.
3. Choisir un rayon de 2, 5, 10 ou 20 km, puis cocher plusieurs magasins par enseigne.
   Chaque section classe les magasins par distance croissante. La recherche textuelle
   et « Mes magasins uniquement » filtrent la liste déjà chargée sans requête réseau.
4. Les changements sont enregistrés immédiatement. Réduire le rayon ne désélectionne
   aucun magasin : ceux qui se retrouvent à l’extérieur restent indiqués « Hors rayon ».
   Agrandir le rayon exige une nouvelle recherche explicite et affiche cette limite.

Les distances sont calculées à vol d’oiseau (Haversine). Ce ne sont ni des trajets ni
des zones de livraison. Une adresse limitée à une rue ou une commune est annoncée
comme approximative. Des magasins sans adresse complète restent repérables sur OSM.

## Données et vie privée

- Stockage local versionné `v2:shopping-stores:<userId>` ou `v2:shopping-stores:guest`.
  Adresse, sélection et dernière zone recherchée sont conservées dans le navigateur,
  sans synchronisation ni écriture dans la base Price Checker.
- À la demande de l’utilisateur, son texte d’adresse est transmis directement au
  [service de géocodage IGN](https://ignf.github.io/cartes.gouv.fr-documentation/fr/guides-utilisateur/utiliser-les-services-de-la-geoplateforme/geocodage/).
  Seuls les points et le rayon sont ensuite envoyés à
  [Overpass OpenStreetMap France](https://wiki.openstreetmap.org/wiki/FR:Servers/overpass.openstreetmap.fr).
  Les deux requêtes omettent les cookies et le référent. L’interface l’explique avant
  leur lancement. Il n’y a ni géolocalisation automatique ni adresse dans l’URL de l’application.
- Les requêtes sont bornées et annulables, sans relance automatique après refus ou
  erreur. La lecture retourne au plus 1 000 magasins ; la troncature est annoncée.
- L’adresse peut être effacée sans perdre les magasins sélectionnés. Les préférences
  sont conservées à la déconnexion, comme les filtres locaux existants ; supprimer un
  compte efface sa clé locale exacte, sans toucher aux autres comptes ou au visiteur.
- Un échec de stockage n’est pas présenté comme un enregistrement réussi. Un résultat
  tardif ou une modification dans un autre onglet ne rétablit pas une ancienne adresse.

## Périmètre

La source de la section complémentaire est l’annuaire collaboratif OSM (`supermarket`, `convenience`, `frozen_food`),
pas les catalogues des enseignes. Il peut être incomplet ou daté. Les magasins sont
identifiés par type et numéro OSM ; deux points de vente ne sont pas fusionnés à partir
de leur nom. Les variantes d’une enseigne sont seulement regroupées pour l’affichage.
L’attribution aux contributeurs OSM et la licence ODbL sont visibles sur la page.

Cette liste est une préférence locale. Elle ne modifie pas les filtres du panier,
ne crée aucun magasin dans la base et ne change pas la session des sites marchands.
La recherche par extension continue de contrôler le magasin et le mode réels du site.
Un lien géographique n’est pas une preuve d’éligibilité au drive ou à la livraison,
ni une correspondance automatique avec une clé magasin de connecteur. Les adaptateurs
et les parsers propres aux enseignes restent dans le dépôt privé.

## Validation locale

Tests de distances, classement, sélection hors rayon, isolation des comptes,
validation des réponses et des liens, appels réseau bornés sans cookies,
erreurs réseau/stockage, annulation et changements entre onglets.
Essai Chrome sur une adresse publique à Maisons-Laffitte : localisation, recherche,
sélection de deux magasins, réduction du rayon et rechargement. Les préférences de
test ont ensuite été effacées. Aucun compte de production n’a été modifié.

Le parcours officiel a également été joué dans Chrome : réponse de 50 magasins,
quatre à moins de 5 km de l’adresse publique choisie, sélection de deux magasins,
réduction du rayon à 2 km, maintien du magasin sélectionné hors rayon, puis rechargement.
Le magasin actif du site est resté inchangé. Les tests couvrent les réponses ambiguës,
les résultats tardifs, l’isolation des comptes et les échecs de stockage.

Le parcours Auchan a été joué dans Chrome avec l’extension 0.6.0 : confirmation de
Maisons-Laffitte parmi les communes du code postal 78600, résultat Houilles dans le
rayon de 5 km, élargissement à 10 km avec plusieurs Drives et Click & Collect,
sélection puis rechargement. Le choix reste enregistré, l’adresse de départ reste
intacte et le magasin actif du site ne change pas. Le choix de test a été retiré.

## Destinations de livraison en ligne

Les extensions peuvent proposer un canal `delivery` distinct du `drive` pour les
paramètres locaux. Une destination par commune utilise `identification: "delivery_area"`
et `delivery_area: {city, postcode}`. Son `distance_km` vaut obligatoirement `null` :
elle ne représente pas un magasin physique et n'est pas filtrée par le rayon des Drives.
L'interface affiche « Zone de livraison », avec une case indépendante du retrait.
Les identités locales incluent le canal. Effacer l'adresse de départ conserve les
destinations cochées, mais retire l'adresse personnelle et les résultats de proximité.

Une enseigne peut également proposer la livraison depuis un magasin physique avec
`identification: "store_id"` et une distance réelle. Cette distance reste affichée,
mais le rayon de retrait ne masque pas ce choix de livraison. Les services annoncés
par le site ne garantissent pas un créneau ni la validation finale de l'adresse.

## Catalogue avant le choix du mode

Un résultat de recherche peut identifier le magasin sans avoir encore choisi son
mode de commande. Il annonce alors `catalogue_channels: ["drive", "delivery"]`
(ou un seul service), avec `identification: "store_id"`, `verified: true` et
`channel_verified: false`. Le canal demandé et l'identifiant doivent toujours
correspondre au magasin coché. Le cœur affiche « Catalogue du magasin », les
services disponibles et la réserve sur l'éligibilité de la livraison. Ces données
ne constituent pas une confirmation de créneau ni un relevé de prix publié.
