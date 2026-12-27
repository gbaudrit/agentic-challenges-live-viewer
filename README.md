# Agentic Challenges Live Viewer

Un visualiseur local pour suivre la composition d’une figure SVG pendant que des agents travaillent dans des worktrees Git.

| Live Workspace | Integrated Result |
| --- | --- |
| Lit les SVG actuels des worktrees des branches configurées, y compris les fichiers non commités. | Lit les SVG dans les objets du commit pointé par la référence d’intégration locale. |
| Affiche la version intégrée avec un libellé explicite si le SVG ou son worktree manque. Les SVG invalides sont signalés et retirés de la scène. | Affiche le commit utilisé. Les modifications du répertoire de travail n’affectent pas cette vue. |

Les statuts décrivent la disponibilité des pièces. La qualification des issues relève du workflow GitHub du projet.

## Installation et démonstration

Prérequis sous Windows ou Linux — Node.js 22.12+, 24 ou 26, npm, Git 2.37+ et un navigateur récent.

```sh
npm ci
npm run build
npm run demo
```

`npm run demo` crée un dépôt Git temporaire isolé avec quatre worktrees et affiche la commande de démarrage. **House Puzzle est une fixture préparée pour la démonstration.** Trois pièces sont commitées dans la référence d’intégration et cinq sont visibles dans les worktrees. Le toit de travail, la porte et les fenêtres, et le soleil illustrent des changements non commités.

1. Exécuter la commande affichée et ouvrir l’adresse indiquée, par défaut `http://127.0.0.1:4173`.
2. Ouvrir le fichier SVG du toit de travail, indiqué par la fixture, dans un éditeur. Remplacer la couleur `#285752` et enregistrer. Le toit change dans **Live Workspace**. Comparer avec **Integrated Result**, qui continue de représenter le commit affiché.
3. Utiliser **Plein écran** pour la projection. Arrêter le serveur avec Ctrl+C.

Un autre port peut être choisi avec `--port 4180`. Sous PowerShell, utiliser `npm.cmd` si l’exécution des scripts PowerShell est désactivée.

## Démarrer ou ouvrir un challenge

```sh
npm start
```

Ouvrir l’adresse affichée, choisir un mode et utiliser **Parcourir…** pour sélectionner le checkout principal ou un worktree.

- **Démarrer un nouveau challenge** importe un ZIP local ou téléchargé depuis une URL HTTP(S). L’archive est extraite à la racine du worktree sélectionné. Si elle contient un seul dossier de premier niveau avec `agentic-challenge.json`, le contenu de ce dossier est placé directement à la racine. Le Viewer ouvre automatiquement un manifeste valide. Si aucun manifeste utilisable n’est disponible, il propose de choisir un JSON après l’extraction.
- **Ouvrir un challenge en cours** observe le dépôt en lecture seule. Le Viewer cherche `agentic-challenge.json` à la racine du worktree. Si le fichier est absent ou invalide, choisir un manifeste JSON, éventuellement externe au dépôt.

L’import ZIP vérifie les chemins, les collisions et l’intégrité des fichiers avant l’installation. Une collision avec un fichier existant interrompt l’import sans l’écraser. Les limites sont de 256 Mio pour le ZIP et de 2 Gio après extraction. Cette opération ajoute des fichiers dans le worktree choisi. Les commits et les références Git restent gérés par le workflow du projet.

Le sélecteur s’ouvre sur le bureau où tourne le serveur. Il utilise le dialogue de Windows ou, sous Linux, Zenity ou KDialog dans une session graphique. La saisie du chemin reste possible dans le champ.

Le bouton **Configurer le challenge** permet de revenir à ces deux modes pendant que le serveur tourne. Les chemins relatifs sont résolus depuis le dossier de lancement du Viewer.

### Options en ligne de commande

Pour choisir les fichiers dans le terminal, lancer `npm start -- --interactive`. Pour automatiser le démarrage, passer les chemins directement.

```sh
npm start -- --repo "/chemin/du/depot" --manifest "/chemin/du/challenge.json"
```

Avec `--repo` seul, le Viewer tente d’utiliser le manifeste par défaut et ouvre la configuration dans l’IHM si un autre fichier est nécessaire.

Git découvre les worktrees enregistrés, quel que soit leur emplacement. Le Viewer relance le contrôle des fichiers, des worktrees et de la référence locale une seconde après chaque passage. La durée du contrôle et du rendu dépend du nombre et de la taille des SVG. Le navigateur reçoit les changements via SSE et reprend un état complet après une reconnexion.

### Manifeste

```json
{
  "name": "House Puzzle",
  "viewBox": "0 0 400 320",
  "integrationRef": "refs/heads/integration/house-puzzle",
  "pieces": [
    { "id": "walls", "name": "Murs", "branch": "feature/walls", "path": "src/pieces/walls.svg", "layer": 1 },
    { "id": "roof", "name": "Toit", "branch": "feature/roof", "path": "src/pieces/roof.svg", "layer": 2 }
  ]
}
```

- `viewBox` donne l’origine, la largeur et la hauteur du référentiel commun. Chaque SVG doit déclarer ces quatre coordonnées.
- `integrationRef` est une référence Git locale complète (`refs/heads/…`, `refs/remotes/…` ou `refs/tags/…`) qui désigne un commit. La synchronisation des références distantes se fait avec le workflow Git habituel, en dehors du Viewer.
- `pieces` contient de 1 à 5 000 pièces avec des identifiants uniques. `branch` contient le nom exact de la branche locale propriétaire, tel que `feature/walls`. `path` est relatif à la racine du worktree, avec des séparateurs `/`. Les niveaux `layer` croissent de l’arrière vers l’avant. À niveau égal, l’ordre du manifeste s’applique.
- Les pièces sont des SVG autonomes UTF-8 d’au plus 256 Kio. Les formes usuelles, groupes, texte, transformations, dégradés, découpes et masques locaux sont pris en charge. Utiliser des attributs de présentation comme `fill` et `stroke`. Les scripts, feuilles de style, liens, images embarquées, références externes et chemins passant par des liens symboliques sont refusés.

### Suivre un worktree Claude Code

Depuis le dépôt à observer, lancer `claude --worktree house-roof`. Après création du worktree, exécuter `git worktree list --porcelain` depuis le dépôt pour relever la branche exacte. Reporter son nom sans le préfixe `refs/heads/` dans le champ `branch` de la pièce. [Documentation Claude Code sur les worktrees](https://code.claude.com/docs/en/worktrees)

Lancer le Viewer avec le manifeste et demander à Claude Code d’éditer le SVG de la pièce dans ce worktree, en conservant le `viewBox` commun. Enregistrer la pièce sans commit pour constater la différence entre les panneaux. Après une modification du manifeste, le rouvrir depuis **Configurer le challenge**.

## Tests

```sh
npm run build
npm test
npx playwright install chromium
npm run test:e2e
```

Les tests utilisent des fixtures locales temporaires. La CI exécute la compilation et les deux suites sur Windows et Linux.
