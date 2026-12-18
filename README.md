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

Options : `--depth N` (finesse des modules, 2 par défaut), `--root com.ma.app`, `--tests`, `--repo DIR`, `--port N`.

## Dans le diagramme

- **Vert** : nouveau module ou nouvelle dépendance. **Rouge pointillé** : supprimé. **Point orange** : fichiers ajoutés ou retirés dans le module.
- **Rouge épais avec un !** : règle d'architecture violée, ou cycle entre deux modules.
- **Glisser** un module pour le placer ; la disposition est gardée d'un commit à l'autre.
- **Cliquer** un module : ses dépendances entrantes et sortantes. Cliquer une flèche : les fichiers et imports qui la créent.
- **Commenter** : sur un module, une flèche, ou une méthode / propriété précise. « Résolu » quand c'est corrigé.

### Revue du code

Clique un module modifié : le panneau s'élargit et liste, **classe par classe**, ce qui a bougé :

| Étiquette | Sens |
|---|---|
| `AJOUTÉ` / `SUPPRIMÉ` | propriété, méthode, constructeur ou bloc `init` apparu ou disparu |
| `SIGNATURE` | paramètres, type de retour, visibilité ou modificateurs changés (ancienne et nouvelle signature affichées) |
| `CODE MODIFIÉ` | même signature, corps différent |

Clique une ligne pour voir le **diff du code de ce membre** et le commenter. Les paramètres `val`/`var` du constructeur comptent comme des propriétés, les fonctions de haut niveau (`@Composable` par exemple) sont regroupées par fichier, et une classe déplacée d'un fichier à l'autre dans le même module est reconnue par son nom. Les boîtes du diagramme affichent le total `+ajouts ~modifs −suppressions`.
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
