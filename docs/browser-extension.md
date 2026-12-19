# Relevés par extension de navigateur

## Préparer une instance de développement

1. Dans **Paramètres → Serveur**, mettre à jour l’instance V2 de développement puis recharger le site. Utiliser une adresse HTTPS ou localhost.
2. Dans **Paramètres → Connecteurs**, ouvrir le dépôt de confiance et cliquer sur **Récupérer le catalogue dev**. Vérifier la révision affichée. Cette action est réservée aux administrateurs sur une instance configurée avec `APP_ENV=dev`. Le bouton habituel continue de lire la branche par défaut.
3. Désactiver les éventuels connecteurs en conflit, puis installer ou mettre à jour le connecteur de type **Extension de navigateur**. La récupération du catalogue seule ne modifie aucune installation.

## Essai sur ordinateur

Une fois le connecteur activé, un compte connecté peut télécharger l’archive dans **Paramètres → Général**. Les fichiers proviennent de la révision Git installée.

1. Décompresser l’archive dans un dossier permanent.
2. Dans un navigateur Chromium de test, ouvrir la page des extensions, activer le mode développeur et choisir **Charger l’extension non empaquetée**. Sélectionner le dossier puis recharger Price Checker.
3. Choisir les magasins dans le filtre du compte, ou dans les filtres du panier. En l’absence de point de vente explicite, aucune lecture ne démarre. Certaines enseignes exigent que le magasin soit également choisi sur leur site.
4. Ajouter un produit identifié par son code-barres. Le navigateur cherche automatiquement le prix si nécessaire. Les articles désactivés, groupes, sélections, textes libres et lignes ajoutées par d’autres membres du panier partagé sont exclus.

Le panier affiche l’état de la lecture. Le calcul du comparatif conserve sa commande et sa tarification. Les relevés automatiques ne déclenchent aucun débit ni nouvelle demande de comparatif. Un comparatif déjà enregistré reste un instantané.

## Fonctionnement

- L’application web envoie `ping` à sa propre origine. Une extension répond avec son identifiant, sa version et sa révision. Si le navigateur est hors ligne, l’application attend son retour.
- La page demande un plan à `POST /api/v2/extension/plan`, par lots de dix produits et de cinquante magasins au maximum. Chaque réponse porte sur un seul point de vente. V2 vérifie l’installation active, les magasins publics et les EAN des produits actuels. Un identifiant externe de magasin a priorité. À défaut, le nom, la ville et le code postal doivent correspondre à un magasin déclaré dans le connecteur.
- Le serveur ignore les produits retirés de la gamme, les relevés publiés des sept derniers jours et les prix du cache encore valides. Une réservation unique de cinq minutes évite que plusieurs navigateurs lisent en même temps le même produit dans le même magasin et le même canal. La limite du pilote est de 200 réservations par compte et par jour à Paris, avec un maximum de 180 demandes de plan par heure. Les réservations annulées comptent dans le plafond.
- Une demande `refresh` transporte seulement l’identité du connecteur, l’adaptateur, la clé du magasin et les couples identifiant produit et EAN. Le navigateur ne reçoit aucune URL d’enseigne à exécuter. L’extension doit imposer ses destinations, vérifier l’EAN et le point de vente, espacer ses requêtes et arrêter la lecture si le site la refuse. Le site V2 n’a besoin d’aucun jeton personnel. Les cookies des enseignes restent dans le navigateur.
- La page rapproche chaque message `progress` de la liste prévue. Elle ajoute la réservation restée sur la page, puis transmet le prix en euros et la disponibilité à `POST /api/v2/extension/readings`. Le serveur recontrôle le compte, le magasin, l’EAN, la révision et la réservation à usage unique. En cas d’annulation, `POST /api/v2/extension/release` libère les demandes inachevées de ce compte.
- Un prix client reste **non vérifié**. Un compte pourrait fabriquer sa réponse et un panier personnel reste local. Le serveur ne peut garantir le contenu de ce panier ou l’authenticité d’un prix. Le cache partagé est utilisable pendant 48 heures dans le comparatif, séparément des observations publiées. Un résultat négatif ne retire jamais un article de la gamme. Une désactivation ou un changement de révision masque les entrées concernées, une désinstallation les supprime. Les lignes expirées sont nettoyées lors des demandes suivantes.

## Limites du pilote

Une extension non empaquetée exige un rechargement manuel à chaque mise à jour. Pour restaurer ou remplacer la copie locale, télécharger à nouveau l’archive, remplacer les fichiers dans le même dossier et recharger l’extension puis le site. La version minimale figure dans le contrat. Pour ce pilote la révision exacte est exigée, y compris après un retour arrière.

Pour une diffusion grand public, évaluer une extension stable signée, l’association explicite à une instance et les mises à jour des magasins de navigateurs. Les scripts doivent être livrés dans le paquet signé. Évaluer Firefox sur ordinateur et Android avant de retenir cette voie pour les téléphones. Le test Chromium sur ordinateur ne valide ni le mobile ni les sites réels.

L’administrateur doit examiner les origines, le code et les conditions des enseignes avant une diffusion. Tous les fichiers déclarés deviennent lisibles par les utilisateurs connectés, même avec un dépôt privé. Les connecteurs Python déjà actifs gardent leurs propres traitements. Vérifier leurs réglages et désactiver les collectes concurrentes avant le pilote.

Le [contrat des connecteurs](connector-stores.md) détaille les fichiers à fournir.
