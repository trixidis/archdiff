# archdiff

Les agents écrivent plus de code qu'on ne peut en relire ligne par ligne. archdiff répond à deux questions sur une PR Kotlin :

1. **Que faut-il lire ?** Chaque fichier modifié est classé *à lire*, *à survoler* ou *mécanique*, avec les raisons.
2. **Qu'est-ce qui change dans l'architecture ?** Un diagramme des modules (Gradle ou packages) et de leurs dépendances, avant et après.

Tu commentes une ligne, un fichier, une méthode, un module ou une flèche ; les commentaires partent à l'agent, qui corrige. Au passage suivant, seuls les fichiers qui ont changé depuis ta lecture redeviennent « non lus ».

## L'application (Rust + Tauri)

Une fenêtre avec tes PR à relire : à gauche celles de tes dépôts, à droite leur tri, les modules touchés et les fichiers à lire en premier. `⌘K` (ou double Maj) ouvre la palette : chercher, coller l'adresse d'une PR, relire ta branche.

```bash
scripts/bundle-macos.sh --install    # construit archdiff.app et la copie dans /Applications
```

Il faut Rust (`cargo`), et `gh` connecté pour lister les PR. Ajoute ensuite un clone local avec « Ajouter un dépôt » ; la liste est gardée dans `~/.archdiff/repos.json`. Pour compter les fichiers à lire, l'application télécharge les commits des PR ouvertes dans tes clones, sans toucher à tes branches ni à tes fichiers.

Dans le diff, `⌘B` ou `⌘+clic` sur un nom va à sa déclaration ; sur une déclaration, liste ses utilisations, modifiées ou non. `⌘[` revient en arrière. Il n'y a pas de résolution de types : les méthodes sont trouvées par leur nom, et l'aperçu le signale.

La même chose en ligne de commande, après `cargo build --release` :

```bash
target/release/archdiff home         # l'écran d'accueil dans le navigateur
target/release/archdiff pr 123       # mêmes commandes et options que la version Node
```

`core/` contient l'analyse, `src-tauri/` la fenêtre. La version Node (`bin/`, `src/`) reste la référence tant que les deux coexistent : `scripts/compare.py <dépôt>…` compare leurs sorties sur de vrais commits, et `ARCHDIFF_BIN=target/release/archdiff node --test test/cli.test.js test/github.test.js` rejoue les tests de la ligne de commande sur le binaire Rust.

## Démarrer

Node 18+ et Git, rien d'autre (aucune dépendance npm).

```bash
git clone <ce dépôt> && cd archdiff && npm link   # installe la commande « archdiff »

cd ~/projets/MonAppKotlin
archdiff serve origin/main HEAD        # ouvre http://localhost:4747
```

Pour voir à quoi ça ressemble sans projet sous la main :

```bash
node examples/demo.js --serve   # une PR d'agent fictive : 24 fichiers, 10 à lire, quelques pièges
```

| Commande | Ce qu'elle fait |
|---|---|
| `archdiff pr [BASE \| numéro]` | La review de ta branche, ou d'une PR GitHub avec ses commentaires. |
| `archdiff serve [FROM] [TO]` | La review entre deux révisions. Par défaut, du point de départ de ta branche aux fichiers locaux non commités. |
| `archdiff triage [FROM] [TO]` | Le tri en texte. `--md` pour un commentaire de PR, `--json` pour un script. |
| `archdiff diff [FROM] [TO]` | Résumé texte. Code de sortie 1 s'il y a une **nouvelle** violation : utilisable en CI. |
| `archdiff export FROM TO -o diff.html` | Page autonome, sans serveur (à joindre à une PR par exemple). Contient le code des fichiers modifiés, sauf avec `--no-code`. |
| `archdiff notes [FROM] [TO]` | Les commentaires ouverts, en Markdown, avec les fichiers en cause, prêts pour l'agent. |

Options : `--by gradle|package`, `--depth N` (finesse des modules en découpage par package, 2 par défaut), `--root com.ma.app`, `--tests`, `--repo DIR`, `--port N`, `--no-open`, `--direct`.

La comparaison part toujours de l'**ancêtre commun** de `FROM` et `TO` : ce qui a avancé sur `main` entre-temps n'apparaît pas. `--direct` compare les deux révisions telles quelles. `--pr 42` remplace `FROM` et `TO` dans toutes les commandes.

## Le tri

| Niveau | Ce que ça veut dire |
|---|---|
| **À lire** | Au moins une raison forte, ou deux raisons faibles. |
| **À survoler** | Rien d'inquiétant trouvé, mais le comportement peut changer. |
| **Mécanique** | **Démontré** sans effet sur le comportement, ou documentation. |

Un fichier n'est jamais « mécanique » par défaut. Il faut une preuve : même code aux espaces et commentaires près, déplacement, ou renommage cohérent dans tout le diff. Remplacer `allow()` par `deny()` quand `deny()` existait déjà n'est pas un renommage. Un import qui fait pointer le même nom vers une autre classe est à lire.

**Raisons fortes :** règle violée ou cycle, logique du domaine, zone sensible (auth, paiement, permissions…), signature publique modifiée et utilisée, code très utilisé, garde-fou retiré, exception avalée, tests supprimés, désactivés ou dont la valeur attendue a changé, migration, format persisté, dépendance externe, CI, manifeste, binaire, secret, langage non analysé.

**Raisons faibles :** condition ou constante modifiée, aucun test du diff, quelques utilisateurs, concurrence, `!!`, `@Suppress`, gros changement…

Il n'y a pas de score ni d'IA : les mêmes commits donnent toujours le même tri, et chaque raison est affichée. « À survoler » n'est pas une garantie d'absence de bug.

Les coches « lu » restent dans ton navigateur. Raccourcis : `j` / `k` pour changer de fichier, `v` pour marquer lu et passer au suivant.

Pour adapter le tri à ton projet, dans `.archdiff/rules.json` :

```json
{
  "triage": {
    "read": ["*/billing/*"],
    "skim": ["*/preview/*"],
    "generated": ["*/generated/*"]
  }
}
```

`read` force la lecture. `skim` ignore les raisons faibles, jamais les fortes. `generated` classe en mécanique, et n'est pris en compte que si la règle existe déjà dans la révision de base : une PR ne peut pas se déclarer elle-même sans risque.

## Les commentaires

Clique un numéro de ligne du diff pour commenter cette ligne. Le commentaire retient le texte de la ligne : si le code se décale, il suit ; si la ligne a changé, il est affiché sous le diff avec le code d'origine.

### Ouvrir une PR GitHub

```bash
archdiff pr 42
```

Il faut un clone du dépôt et, pour lire les commentaires, la CLI [`gh`](https://cli.github.com) connectée avec un compte qui y a accès. Sans elle, le diff et le tri marchent quand même. archdiff récupère les commits de la PR sans toucher à tes branches ni à tes fichiers, puis affiche les fils sous les lignes concernées, et la discussion générale en bas de la liste. Recharge la page pour voir les nouveautés.

**archdiff n'écrit rien sur GitHub.** Tes commentaires restent dans `.archdiff/state.json`.

Les commentaires GitHub ne partent pas à l'agent d'office : n'importe qui peut écrire sur une PR publique, y compris des instructions pour ton agent. Clique sur « Transmettre à l'agent » pour ceux que tu retiens ; ils sont cités comme venant de GitHub.

Un export fait avec `--pr` contient aussi ces commentaires.

## Sur une PR Android

### En local, sans rien installer

```bash
cd ~/projets/MonAppAndroid
npx -y github:trixidis/archdiff pr          # ta branche, depuis son point de départ (fichiers non commités compris)
npx -y github:trixidis/archdiff pr 123      # la PR n°123 d'un collègue, sans changer de branche
npx -y github:trixidis/archdiff pr develop  # si ta branche part de develop
```

Le point de départ est le `merge-base` avec la branche cible (`origin/HEAD`, sinon `main`, `master` ou `develop`) : tu ne vois que ce que la PR change, pas ce qui a été mergé dans main entre-temps.

### Dans la CI (GitHub Actions)

Copie [`examples/github-workflow.yml`](examples/github-workflow.yml) dans `.github/workflows/archdiff.yml` :

```yaml
on:
  pull_request:
    paths: ['**/*.kt', '.archdiff/**']
permissions:
  contents: read
  pull-requests: write
jobs:
  archdiff:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: trixidis/archdiff@main
```

À chaque push sur la PR :

- **un commentaire** (toujours le même, mis à jour) avec le verdict, le **tri des fichiers**, les nouvelles violations et les fichiers qui les causent, un **schéma Mermaid** des modules touchés (GitHub l'affiche directement), et la revue classe par classe repliée par module ;
- **la page interactive** (vue Composants, revue, diff) en artefact `archdiff` du run : télécharge, dézippe, ouvre ;
- **le job échoue** si la PR ajoute une violation de `.archdiff/rules.json` (désactivable avec `fail-on-violation: 'false'`). Mets ce job en « required » dans la protection de branche pour bloquer le merge.

Rien ne sort de GitHub : pas de service externe, le code reste dans le runner.

`archdiff report FROM TO` produit le même Markdown en local.

## Projets multi-modules

Si le dépôt a un `settings.gradle(.kts)` avec plusieurs `include`, archdiff raisonne en **modules Gradle** : une boîte par module (`:core:data`, `:feature:checkout:impl`…), un cadre par groupe (`core`, `feature`…). Les flèches viennent de deux sources, distinguées au clic sur une flèche :

- les **`import`** qui pointent vers un symbole déclaré dans un autre module ;
- les **dépendances déclarées** dans les `build.gradle(.kts)` : `implementation(project(":x"))`, `api(projects.core.data)`… (les configurations de test sont ignorées sans `--tests`).

Une dépendance déclarée sans aucun import est signalée (peut-être superflue) ; un import sans déclaration directe aussi (transitivité `api` ou plugin de convention). Les changements de `build.gradle.kts` apparaissent dans le diff du module. Pour revenir au découpage par packages : `--by package`.

**Vue Impact** (cochée par défaut dès qu'il y a des changements) : seuls les modules touchés par la branche sont affichés en entier, leurs **voisins directs** en version compacte, et le reste est **replié** par cadre (« + 48 inchangés ▸ », un clic pour déplier). Seules les flèches qui touchent un module modifié sont tracées. Le fil d'Ariane indique « Impact : 4 touchés + 15 voisins sur 30 ». La case vaut à tous les niveaux : dans une couche ouverte, même filtre limité à la couche ; dans le détail d'un module, seules les **classes modifiées** sont affichées, avec leurs **membres modifiés** (« + 3 inchangés »), et les autres classes sont repliées (« + 1 classe inchangée ▸ »).

Pour essayer : `node examples/multimodule.js --serve` (une appli fictive de 30 modules et une branche qui casse deux règles).

## API publique et rayon d'impact

Pour chaque module modifié, archdiff sépare ce que **les autres modules voient** (déclarations `public`/`protected` de classes elles-mêmes publiques, fonctions de haut niveau) de l'**interne** (`private`, `internal`, corps de fonctions).

- **Badge sur la boîte** : `API ⚠` rouge si l'API change de façon **cassante** (suppression, signature modifiée, déclaration qui n'est plus publique), `API +` vert si elle ne fait que **s'enrichir**, `API` gris si aucun module ne dépend de celui-ci (sans risque pour les autres).
- **Survol** d'une boîte badgée : les modules qui **importent ce qui change** s'allument en rouge, les autres dépendants directs en orange, les indirects en pointillés ; le reste s'efface.
- **Panneau** : la liste des changements d'API (avant/après), le rayon d'impact (« utilisé par 9 modules, 10 en indirect, 9 importent ce qui change ») et le bouton **Montrer l'impact** qui garde le surlignage et fait apparaître les dépendants même repliés (Échap pour l'enlever).
- Un module modifié sans changement d'API affiche « API publique inchangée » : tu sais que tu peux passer vite.
- En-tête : « API cassée : 2 modules ». Le commentaire de PR a une section **API publique** avec le diff des signatures cassantes.

## Deux vues du diagramme

**Composants** (par défaut), à la manière de l'outil montré par Uncle Bob : un **cadre par couche** (`domain`, `data`, `ui`…), et dans chaque cadre une **boîte par module qui liste directement son contenu** (classes, fonctions de haut niveau). Le chiffre en haut à gauche d'une boîte est son **niveau de dépendance** : 0 = ne dépend d'aucun autre module, et les fondations sont placées en haut.

- **Double-clic** sur le titre d'un cadre : ouvre cette couche seule. **Double-clic** sur une boîte : ouvre le module, une boîte par classe avec ses propriétés et méthodes.
- **Échap** (ou ←) : remonte d'un niveau. Le fil d'Ariane en haut à gauche permet aussi de remonter.
- **Clic sur une ligne d'une boîte** (une classe, une méthode, une propriété) : sa fiche s'ouvre dans le panneau, avec sa signature avant/après, son **diff** (les vraies lignes Git, numérotées), le bouton « Voir dans le diff du fichier », les modules qui l'importent si son API change, et ses commentaires. Une classe affiche la liste de ses membres, chacun cliquable. Un membre inchangé montre son code.
- **Regrouper les flèches** : une seule flèche par paire de couches, avec le nombre de dépendances.
- Dans une boîte, le vert signale un ajout, le rouge barré une suppression, l'orange une modification. Clique une méthode en orange pour ouvrir son diff.

**Graphe** : les modules en nœuds et les dépendances en flèches, pratique pour suivre une dépendance précise.

## Se déplacer (comme sur Miro)

| Geste | Effet |
|---|---|
| Deux doigts sur le trackpad | se déplacer |
| Pincer, ou Ctrl + molette | zoomer sur le pointeur |
| Molette de souris | zoomer (mode « Auto » ; le bouton en bas à droite force Trackpad ou Souris) |
| Glisser le fond, **Espace + glisser** ou clic molette + glisser (même au-dessus des boîtes) | se déplacer |
| Flèches (Shift pour aller plus loin) | se déplacer |
| `+` / `−` · `0` · `Shift+1` | zoomer / dézoomer · 100 % · tout afficher |
| Mini-carte en bas à droite | cliquer ou glisser pour aller à un endroit |
| Tablette : un doigt / deux doigts | se déplacer / zoomer |

## Dans le diagramme

- **Vert** : nouveau module ou nouvelle dépendance. **Rouge pointillé** : supprimé. **Point orange** : fichiers ajoutés, retirés ou modifiés dans le module.
- **Rouge épais avec un !** : règle d'architecture violée, ou cycle entre modules, quelle que soit sa longueur.
- **Glisser** un module pour le placer ; la disposition est gardée d'un commit à l'autre.
- **Cliquer** un module : ses dépendances entrantes et sortantes. Cliquer une flèche : les fichiers et imports qui la créent.
- **Commenter** : sur un module, une flèche, ou une méthode / propriété précise. « Résolu » quand c'est corrigé.

### Revue du code

Clique un module modifié : le panneau s'élargit, avec deux onglets (et un bouton **Plein écran** pour relire confortablement).

**Diff des fichiers** : le vrai `git diff` de chaque fichier du module, avec les numéros de ligne avant/après, les lignes ajoutées en vert et supprimées en rouge, et le total `+/−` par fichier. **Clique un numéro de ligne pour commenter cette ligne**, comme dans une pull request.

**Par classe** : classe par classe, ce qui a bougé :

| Étiquette | Sens |
|---|---|
| `AJOUTÉ` / `SUPPRIMÉ` | propriété, méthode, constructeur ou bloc `init` apparu ou disparu |
| `SIGNATURE` | paramètres, type de retour, visibilité ou modificateurs changés (ancienne et nouvelle signature affichées) |
| `CODE MODIFIÉ` | même signature, corps différent |

Clique une ligne pour voir le **diff de ce membre** (les mêmes lignes que le diff Git, avec leurs numéros) et le commenter. Les paramètres `val`/`var` du constructeur comptent comme des propriétés, les fonctions de haut niveau (`@Composable` par exemple) sont regroupées par fichier, et une classe déplacée d'un fichier à l'autre dans le même module est reconnue par son nom. Les boîtes du diagramme affichent le total `+ajouts ~modifs −suppressions`.
- **Changements seulement** (coché par défaut s'il y a des changements) : masque ce qui n'a pas bougé.

## Les fichiers dans ton projet

```
.archdiff/
  state.json   positions + commentaires   → à commiter, c'est ta revue d'archi
  rules.json   tes règles de couches
```

Exemple de `rules.json` :

```json
{
  "forbid": [
    { "from": "domain*", "to": "ui*",   "why": "Le domaine ne connaît pas l'UI" },
    { "from": "domain*", "to": "data*", "why": "Le domaine ne dépend pas de l'implémentation" },
    { "from": "data*",   "to": "ui*",   "why": "La couche data ne doit pas connaître l'UI" }
  ]
}
```

Les règles appliquées sont celles de la **révision de base** : une PR ne peut pas assouplir les règles qui la jugent. Si elle les modifie, archdiff le signale, et les nouvelles règles valent une fois fusionnées.

## La boucle avec l'agent

1. L'agent code. Tu lances `archdiff pr` et tu lis ce qui est « à lire ».
2. Tu commentes ce qui ne va pas.
3. « Copier pour l'agent » (ou `archdiff notes`) et tu colles. Le texte dit quels fichiers créent la dépendance.
4. L'agent corrige, tu relances : la flèche a disparu, tu passes le commentaire en résolu.

Pour un agent qui tourne seul, ajoute dans ton `CLAUDE.md` :

```
Avant de finir une tâche, lance `archdiff notes` et traite les commentaires ouverts,
puis `archdiff diff origin/main HEAD` : aucune nouvelle violation n'est acceptée.
```

## Comment c'est calculé

Pour chaque fichier `.kt` de la révision (lu directement dans Git, sans checkout) : sa déclaration `package` et ses `import`. Pour la revue, un analyseur léger (`src/kotlin.js`) lit les déclarations de classes, propriétés et fonctions en ignorant commentaires et chaînes ; ce n'est pas un compilateur, mais il passe sur tout le code de Now in Android sans erreur. Un module = le package tronqué à `--depth` segments sous la racine. Un import vers un autre module = une flèche. Les imports externes (Compose, Ktor…) sont ignorés.

Pour le tri : un petit analyseur lexical Kotlin (`src/lexer.js`) compare les jetons, les signatures et les imports des deux révisions. Il ne résout pas les types : un appel par nom complet sans import n'est pas compté dans les utilisateurs, et un paramètre ou une variable locale renommés sont « à survoler », faute de preuve.

Limites connues : les références au même package sans import ne comptent pas (normal, c'est le même module), les appels par nom complet sans import non plus.

## Idées pour la suite

- Envoyer la review sur GitHub depuis archdiff.
- Commentaires ancrés à une **zone** dessinée sur le canevas, pas seulement à un module.
