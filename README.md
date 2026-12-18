# archdiff

Un diff Git, mais pour l'architecture. Tu choisis deux commits, archdiff te montre les **modules** (packages Kotlin) et les **dépendances** entre eux, avec ce qui a changé en couleur. Tu peux déplacer les modules, cliquer sur une flèche pour voir d'où elle vient, et **laisser un commentaire** sur ce qui ne te va pas. Les commentaires partent ensuite à l'agent, qui corrige. Le diff suivant te dit si c'est réglé.

L'idée : quand l'IA écrit le code, ce qu'on relit, c'est l'architecture, pas les lignes.

## Démarrer

Node 18+ et Git, rien d'autre (aucune dépendance npm).

```bash
git clone <ce dépôt> && cd archdiff && npm link   # installe la commande « archdiff »

cd ~/projets/MonAppKotlin
archdiff serve origin/main HEAD        # ouvre http://localhost:4747
```

Pour voir à quoi ça ressemble sans projet sous la main :

```bash
node examples/demo.js --serve   # petite appli Kotlin fictive, deux commits, deux violations
```

| Commande | Ce qu'elle fait |
|---|---|
| `archdiff serve [FROM] [TO]` | Diagramme interactif. Par défaut `HEAD~1` → fichiers locaux non commités. |
| `archdiff diff [FROM] [TO]` | Résumé texte. Code de sortie 1 s'il y a une **nouvelle** violation : utilisable en CI. |
| `archdiff export FROM TO -o diff.html` | Page autonome, sans serveur (à joindre à une PR par exemple). |
| `archdiff notes` | Les commentaires ouverts, en Markdown, prêts pour l'agent. |

Options : `--by gradle|package`, `--depth N` (finesse des modules en découpage par package, 2 par défaut), `--root com.ma.app`, `--tests`, `--repo DIR`, `--port N`, `--no-open`.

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

- **un commentaire** (toujours le même, mis à jour) avec le verdict, les nouvelles violations et les fichiers qui les causent, un **schéma Mermaid** des modules touchés (GitHub l'affiche directement), et la revue classe par classe repliée par module ;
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

## Deux vues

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

- **Vert** : nouveau module ou nouvelle dépendance. **Rouge pointillé** : supprimé. **Point orange** : fichiers ajoutés ou retirés dans le module.
- **Rouge épais avec un !** : règle d'architecture violée, ou cycle entre deux modules.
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

## La boucle avec l'agent

1. L'agent code. Tu lances `archdiff serve origin/main` et tu regardes.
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

Limites connues de cette v0 : les références au même package sans import ne comptent pas (normal, c'est le même module), les appels par nom complet sans import non plus, et les modules Gradle ne sont pas encore une granularité à part.

## Idées pour la suite

- Granularité **module Gradle** (`settings.gradle.kts` + `project(":x")`).
- Un vrai rendu UML des classes en zoomant dans un module.
- Commentaires ancrés à une **zone** dessinée sur le canevas, pas seulement à un module.
- Action GitHub qui poste l'export dans la PR.
