// Sorts the files of a diff by how much human attention they need.
//   read        something here can hurt: read it line by line
//   skim        a glance is enough
//   mechanical  PROVEN not to change behaviour (never a default, never self-declared by the PR)
// Every decision carries its reasons. No score: one strong reason, or two weak ones, means "read".
'use strict';
const { analyze, sameTokens, compact } = require('./lexer');
const { isTestPath, globToRe } = require('./graph');

const LEVELS = ['read', 'skim', 'mechanical'];
const STAGES = ['config', 'contract', 'logic', 'data', 'wiring', 'ui', 'test', 'other'];
const MANY_USERS = 10, SOME_USERS = 3, BIG_CHANGE = 300;

const plural = (n, one, many = one + 's') => `${n} ${n > 1 ? many : one}`;
const nameList = (xs, max = 3) => xs.slice(0, max).map(x => `\`${x}\``).join(', ') + (xs.length > max ? ` et ${xs.length - max} de plus` : '');

// ---------- files that are not Kotlin sources ----------
// [pattern, level of the reason, stage, text]. First match wins.
const strong = 'strong', weak = 'weak', info = 'info';
const FILE_KINDS = [
  [/(^|\/)\.archdiff\/rules\.json$/, strong, 'config', "Règles d'architecture et de tri"],
  [/(^|\/)\.archdiff\//, info, 'other', "État d'archdiff (commentaires, positions)"],
  [/(^|\/)(\.github\/(workflows|actions)\/|\.gitlab-ci|\.circleci\/|Jenkinsfile|Dockerfile|docker-compose|fastlane\/|bitrise\.yml)/, strong, 'config', 'Intégration continue ou livraison'],
  [/(^|\/)gradle-wrapper\.(jar|properties)$|(^|\/)gradlew(\.bat)?$/, strong, 'config', 'Wrapper Gradle : exécuté sur chaque machine'],
  [/\.(jar|aar|so|dylib|dll|exe|class|dex|apk|wasm)$/i, strong, 'config', 'Binaire exécutable, illisible en review'],
  [/\.(jks|keystore|p12|pem|key|mobileprovision)$|(^|\/)\.env(\.|$)|(^|\/)(google-services\.json|GoogleService-Info\.plist)$/i, strong, 'config', 'Clés ou secrets'],
  [/(^|\/)(AndroidManifest\.xml|network_security_config\.xml|Info\.plist)$|\.entitlements$/, strong, 'config', 'Permissions et surface exposée de l\'appli'],
  [/\.sql$|\.sqm$|\.sq$|(^|\/)migrations?\/|(^|\/)schemas\/.*\.json$/i, strong, 'data', 'Schéma ou migration de base de données'],
  [/(^|\/)(CLAUDE|AGENTS|GEMINI)\.md$|(^|\/)\.(claude|cursor|codex)\/|(^|\/)\.cursorrules$/i, info, 'config', 'Instructions données aux agents'],
  [/(^|\/)(gradle\.lockfile|.*\.lockfile|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Podfile\.lock|Package\.resolved|verification-metadata\.xml)$/, info, 'config', 'Versions verrouillées'],
  [/\.gradle(\.kts)?$|\.versions\.toml$|(^|\/)(gradle|local)\.properties$|(^|\/)(buildSrc|build-logic)\//, info, 'config', 'Configuration de build'],
  [/(^|\/)(proguard|consumer-rules)[^/]*$|\.pro$/, info, 'config', 'Règles R8 / ProGuard'],
  [/(^|\/)res\/|(^|\/)composeResources\/|\.(png|jpe?g|webp|svg|gif|ttf|otf|mp3|mp4|xcassets)$/i, info, 'ui', 'Ressource'],
  [/\.(java|swift|m|mm|c|cc|cpp|h|hpp|rs|go|py|rb|js|jsx|ts|tsx|php|cs|scala|groovy|dart|sh|bash|zsh|ps1|bat)$/i, strong, 'logic', "Code dans un langage qu'archdiff n'analyse pas"],
];
const DOC_RE = /\.(md|markdown|adoc|rst)$|(^|\/)(LICENSE|CHANGELOG|AUTHORS|NOTICE)(\.txt)?$/i;

// ---------- what a changed line can reveal ----------
// Applied to lines without comments, spacing normalised. `side`: count that must grow.
const PATTERNS = [
  ['add', strong, 'coroutine', /\bGlobalScope\b|\brunBlocking\b/g, 'Coroutine bloquante ou hors de tout cycle de vie'],
  ['add', strong, 'data-loss', /\bfallbackToDestructiveMigration\w*/g, 'Migration destructive : perte de données possible'],
  ['add', strong, 'data-loss', /\b(DROP\s+(TABLE|COLUMN|INDEX)|TRUNCATE\s|DELETE\s+FROM|ALTER\s+TABLE)\b/gi, 'SQL qui modifie ou supprime des données'],
  ['add', strong, 'tls', /\b(X509TrustManager|TrustManager|HostnameVerifier|hostnameVerifier|sslSocketFactory|onReceivedSslError)\b/g, 'Vérification TLS personnalisée'],
  ['add', strong, 'webview', /setJavaScriptEnabled|javaScriptEnabled=true|addJavascriptInterface|setAllowFileAccess|allowFileAccess=true/g, 'WebView ouverte à du JavaScript ou à des fichiers'],
  ['add', strong, 'cleartext', /"http:\/\/(?!localhost|127\.0\.0\.1|10\.0\.2\.2|schemas\.|www\.w3\.org)/g, 'URL en clair (http)'],
  ['add', strong, 'crypto', /\b(MessageDigest|Cipher|SecretKeySpec|KeyGenParameterSpec|KeyGenerator|Mac)\.?(getInstance|\()|\bKeyStore\b/g, 'Cryptographie'],
  ['add', strong, 'exec', /\bRuntime\.getRuntime\b|\bProcessBuilder\b|\bDexClassLoader\b/g, 'Exécution de commande ou chargement de code'],
  ['add', strong, 'secret', /\b\w*(api_?key|secret|password|passwd|access_?token)\w*(:String)?=(")(?!\$)[^"\s]{8,}"/gi, 'Secret possiblement écrit en dur'],
  ['add', strong, 'unfinished', /\bTODO\(|\bNotImplementedError\b/g, 'Code inachevé : plante à l\'exécution'],
  ['add', weak, 'non-null', /!!/g, '`!!` ajouté : plantage si null'],
  ['add', weak, 'suppress', /@(file:)?Suppress(Lint|Warnings)?\b/g, 'Avertissement masqué par `@Suppress`'],
  ['add', weak, 'broad-catch', /\bcatch\(\w+:(Exception|Throwable)\)|\brunCatching\b/g, 'Exception attrapée très largement'],
  ['any', weak, 'concurrency', /\b(Mutex|Semaphore|synchronized|Volatile|Atomic\w+|withContext|Dispatchers|async|launch|flowOn|shareIn|stateIn)\b/g, 'Concurrence modifiée'],
  ['del', strong, 'guard-removed', /\b(require|requireNotNull|check|checkNotNull|assert|error|ensureActive)\(|\bthrow\b/g, 'Garde-fou retiré'],
];
const CONTROL = new Set(['if', 'when', 'while', 'for', 'else', '&&', '||', '<=', '>=', '==', '!=', '===', '!==', '?:', '!']);
// `a < b` has a space before the operator, `List<Int>` does not.
const isControl = l => l.toks.some((t, i) => t.t !== 'str' && (CONTROL.has(t.v) || (t.t === 'op' && (t.v === '<' || t.v === '>') && t.ws && !['fun', 'val', 'var'].includes(l.toks[i - 1]?.v))));
const ASSERT_RE = /^(assert\w*|should\w*|verify\w*|coVerify\w*|expect\w*|fail)$/;
const PERSISTED_RE = /^(Entity|Serializable|SerialName|JsonClass|Json|Parcelize|ColumnInfo|Database|Dao|SerializedName)$/;
const NETWORK_RE = /@(GET|POST|PUT|PATCH|DELETE|HTTP|Header|Headers|Query|Path)\b/;
const DOMAIN_RE = /^(domain|usecases?|business|interactors?)$/;
const SENSITIVE = ['auth', 'oauth', 'login', 'signin', 'security', 'crypto', 'payment', 'payments', 'billing', 'checkout', 'permission', 'permissions', 'secret', 'secrets', 'credential', 'credentials', 'password', 'wallet', 'biometric', 'encryption'];
// Trojan-source: characters that make code read differently from what the compiler sees.
const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069]/;
const GENERATED_RE = /@generated\b|DO NOT (EDIT|MODIFY)|[Aa]uto-?generated/;
const DEP_RE = /\b(\w*[iI]mplementation|api|\w*[Aa]pi|kapt|ksp|compileOnly|runtimeOnly|classpath)\b\s*[( ]\s*(?!project\b|projects\.)["'(\w]|^\s*[\w-]+\s*=\s*(\{.*\b(module|group)\s*=|"[\w.-]+:[\w.-]+(:[^"]*)?")|\bmaven\b\s*[({]|\bid\s*\(?\s*["'][^"']+["']\)?\s*version/;

const words = p => p.replace(/\.[^./]+$/, '').split(/[/._-]/).flatMap(s => s.split(/(?<=[a-z0-9])(?=[A-Z])/)).map(s => s.toLowerCase());
const count = (re, s) => (s.match(re) || []).length;

// ---------- repository index ----------
function buildSide(sources, memo) {
  const files = new Map(), tops = new Map(), names = new Set();
  for (const [file, src] of sources) {
    let a = memo.get(src);
    if (!a) memo.set(src, a = analyze(src));
    files.set(file, a);
    for (const d of a.decls) {
      names.add(d.name);
      if (!d.top) continue;
      const fqn = a.pkg ? `${a.pkg}.${d.name}` : d.name;
      if (!tops.has(fqn)) tops.set(fqn, new Set());
      tops.get(fqn).add(file);
    }
  }
  return { files, tops, names };
}

/** What a simple name points to in a file, as far as imports and the project can tell. */
function resolveName(a, name, side) {
  if (a.imports.has(name)) return a.imports.get(name);
  const local = a.pkg ? `${a.pkg}.${name}` : name;
  if (side.tops.has(local)) return local;
  for (const w of a.wildcards) if (side.tops.has(`${w}.${name}`)) return `${w}.${name}`;
  return null;
}

/** file -> files that use one of its top-level declarations */
function buildUsers(side) {
  const users = new Map();
  const add = (fqn, by) => { for (const f of side.tops.get(fqn) || []) if (f !== by) { if (!users.has(f)) users.set(f, new Set()); users.get(f).add(by); } };
  for (const [file, a] of side.files) {
    for (const fqn of a.imports.values()) {
      for (let q = fqn; q; q = q.includes('.') ? q.slice(0, q.lastIndexOf('.')) : '') if (side.tops.has(q)) { add(q, file); break; }
    }
    const own = new Set(a.decls.filter(d => d.top).map(d => d.name));
    for (const id of a.ids) if (!a.imports.has(id) && !own.has(id)) { const r = resolveName(a, id, side); if (r) add(r, file); }
  }
  return users;
}

// ---------- proofs that a Kotlin change is mechanical ----------

/**
 * Declarations renamed across the whole diff: old name gone, new name fresh, one-to-one.
 * `allow` -> `deny` is NOT a rename when `deny` already existed.
 */
function findRenames(pairs, before, after) {
  const votes = new Map();
  for (const [a, b] of pairs) {
    const m = tokenMapping(a, b, before, after);
    if (m) for (const [o, n] of m) { if (!votes.has(o)) votes.set(o, new Set()); votes.get(o).add(n); }
  }
  const out = new Map(), taken = new Map();
  for (const [o, ns] of votes) if (ns.size === 1) { const n = [...ns][0]; taken.set(n, (taken.get(n) || 0) + 1); out.set(o, n); }
  for (const [o, n] of out) if (taken.get(n) > 1) out.delete(o);
  return out;
}

/** Name mapping that turns the body of a into the body of b, or null when there is none. */
function tokenMapping(a, b, before, after) {
  if (a.canon.length !== b.canon.length) return null;
  const map = new Map(), back = new Map();
  for (let i = 0; i < a.canon.length; i++) {
    const x = a.canon[i], y = b.canon[i];
    if (x.t !== y.t) return null;
    if (x.v === y.v) { if (map.has(x.v) && x.t === 'id') return null; continue; }
    if (x.t !== 'id') return null;
    if ((map.has(x.v) && map.get(x.v) !== y.v) || (back.has(y.v) && back.get(y.v) !== x.v)) return null;
    if (before.names.has(y.v) || after.names.has(x.v) || !before.names.has(x.v) || !after.names.has(y.v)) return null;
    if (a.ids.has(y.v)) return null; // would capture a name already used in this file
    map.set(x.v, y.v); back.set(y.v, x.v);
  }
  return map;
}

/** Names that silently point to something else after the change. */
function rebound(a, b, mapping, before, after) {
  const moved = (x, y) => {
    let p = x.split('.'), q = y.split('.');
    while (p.length && q.length) {
      const o = p.join('.'), n = q.join('.');
      if (before.tops.has(o) && !after.tops.has(o) && after.tops.has(n) && !before.tops.has(n)) return true;
      if (p.pop() !== q.pop()) return false;
    }
    return false;
  };
  const out = [];
  for (const id of a.ids) {
    const nid = mapping?.get(id) ?? id;
    const x = resolveName(a, id, before), y = resolveName(b, nid, after);
    if (x === y || (x && y && moved(x, y))) continue;
    out.push({ name: nid, from: x, to: y, internal: (!!y && after.tops.has(y)) || (!!x && before.tops.has(x)) });
  }
  return out;
}

function proveMechanical(change, a, b, ctx) {
  if (!a || !b || a.broken || b.broken) return null;
  if (isTestPath(change.oldPath) !== isTestPath(change.path)) return null;
  const same = sameTokens(a.canon, b.canon);
  let mapping = null;
  if (!same) {
    mapping = tokenMapping(a, b, ctx.before, ctx.after);
    if (!mapping) return null;
    for (const [o, n] of mapping) if (ctx.renames.get(o) !== n) return null;
    // Renaming a persisted field changes the stored or exchanged format.
    if (isPersisted(a) && a.decls.some(d => mapping.has(d.name))) return null;
  }
  const re = rebound(a, b, mapping, ctx.before, ctx.after);
  if (re.length) return { rebound: re };
  // A new wildcard can hide a name from another package, and we cannot see library contents.
  if (b.wildcards.some(w => !a.wildcards.includes(w) && !ctx.projectPackages.has(w))) return null;
  if (mapping?.size) {
    const [o, n] = [...mapping][0];
    return { group: `Renommage ${[...mapping].slice(0, 2).map(([x, y]) => `\`${x}\` → \`${y}\``).join(', ')}${mapping.size > 2 ? '…' : ''}`, code: 'rename', key: `${o}>${n}` };
  }
  if (change.oldPath !== change.path) return { group: 'Fichiers déplacés sans changement de code', code: 'move', detail: `Déplacé depuis \`${change.oldPath}\`` };
  if (a.pkg !== b.pkg || a.imports.size !== b.imports.size || [...a.imports].some(([k, v]) => b.imports.get(k) !== v) || a.wildcards.join() !== b.wildcards.join()) return { group: 'Imports seulement', code: 'imports' };
  if (!sameTokens(a.comments, b.comments)) return { group: 'Commentaires ou mise en forme seulement', code: 'comments' };
  return { group: 'Mise en forme seulement', code: 'format' };
}

// ---------- Kotlin signals ----------
const isPersisted = a => a.body.some((t, i) => t.t === 'id' && PERSISTED_RE.test(t.v) && a.body[i - 1]?.v === '@');

/** Changed lines of one side, comments and spacing removed; lines merely moved cancel out. */
function changedCode(change, a, b) {
  const pick = (an, key) => {
    if (!an) return [];
    const set = new Set();
    for (const h of change.hunks) for (const l of h.lines) if (l.t === (key === 'old' ? '-' : '+')) set.add(key === 'old' ? l.o : l.n);
    const byLine = new Map();
    for (const t of an.body) {
      let hit = false;
      for (let l = t.line; l <= t.endLine && !hit; l++) hit = set.has(l);
      if (hit) { if (!byLine.has(t.line)) byLine.set(t.line, []); byLine.get(t.line).push(t); }
    }
    return [...byLine.values()].map(toks => ({ toks, text: compact(toks) }));
  };
  const del = pick(a, 'old'), add = pick(b, 'new');
  const left = new Map();
  for (const d of del) left.set(d.text, (left.get(d.text) || 0) + 1);
  const keptAdd = add.filter(x => { const n = left.get(x.text) || 0; if (n) left.set(x.text, n - 1); return !n; });
  const right = new Map();
  for (const d of add) right.set(d.text, (right.get(d.text) || 0) + 1);
  const keptDel = del.filter(x => { const n = right.get(x.text) || 0; if (n) right.set(x.text, n - 1); return !n; });
  return { add: keptAdd, del: keptDel };
}

function emptyCatches(a) {
  if (!a) return 0;
  let n = 0;
  for (let i = 0; i < a.body.length; i++) {
    if (a.body[i].v !== 'catch' || a.body[i + 1]?.v !== '(') continue;
    let j = i + 1; while (j < a.body.length && a.body[j].v !== ')') j++;
    if (a.body[j + 1]?.v === '{' && a.body[j + 2]?.v === '}') n++;
  }
  return n;
}

function apiDiff(a, b, after) {
  const group = an => { const m = new Map(); for (const d of an?.decls || []) if (!d.isPrivate) { if (!m.has(d.path)) m.set(d.path, []); m.get(d.path).push(d); } return m; };
  const x = group(a), y = group(b), out = { changed: [], removed: [], added: [] };
  for (const [p, ds] of x) {
    const now = y.get(p);
    if (!now) {
      // Moved to another file of the same package: still there for callers.
      if (ds[0].top && after.tops.has(a.pkg ? `${a.pkg}.${p}` : p)) continue;
      if (!ds[0].top && !y.has(p.slice(0, p.lastIndexOf('.')))) continue; // reported with its owner
      out.removed.push(...ds.map(d => ({ path: p, kind: d.kind, before: d.sig })));
      continue;
    }
    const gone = ds.filter(d => !now.some(e => e.sig === d.sig)), fresh = now.filter(e => !ds.some(d => d.sig === e.sig));
    gone.forEach((d, i) => fresh[i] ? out.changed.push({ path: p, kind: d.kind, before: d.sig, after: fresh[i].sig }) : out.removed.push({ path: p, kind: d.kind, before: d.sig }));
    fresh.slice(gone.length).forEach(e => out.added.push({ path: p, kind: e.kind, after: e.sig }));
  }
  for (const [p, ds] of y) if (!x.has(p)) out.added.push(...ds.map(d => ({ path: p, kind: d.kind, after: d.sig })));
  return out;
}

function kotlinStage(file, a) {
  const seg = [...a.pkg.split('.'), ...file.split('/').slice(0, -1)].map(s => s.toLowerCase());
  const has = (...xs) => xs.some(x => seg.includes(x));
  const annotated = n => a.body.some((t, i) => t.v === n && a.body[i - 1]?.v === '@');
  if (isTestPath(file)) return 'test';
  if (has('di', 'injection') || annotated('Module') || /Module\.kt$/.test(file)) return 'wiring';
  if (annotated('Composable') || has('ui', 'theme', 'components', 'screens', 'widget')) return 'ui';
  const logic = a.body.some(t => t.t === 'id' && (t.v === 'if' || t.v === 'when' || t.v === 'for' || t.v === 'while'));
  if (!logic && (a.decls.some(d => d.kind === 'interface') || has('model', 'models', 'entity', 'api', 'contract'))) return 'contract';
  if (has('data', 'network', 'remote', 'local', 'database', 'repository')) return 'data';
  return 'logic';
}

function kotlinReasons(change, a, b, ctx) {
  const reasons = [];
  const add = (level, code, text) => reasons.push({ level, code, text });
  const now = b || a, file = change.path;
  const stage = kotlinStage(file, now);
  const api = apiDiff(a, b, ctx.after);
  const { add: plus, del: minus } = changedCode(change, a, b);
  const plusText = plus.map(x => x.text).join('\n'), minusText = minus.map(x => x.text).join('\n');
  const users = [...((b ? ctx.users : ctx.usersBefore).get(b ? file : change.oldPath) || [])];
  const usedBy = users.filter(f => !isTestPath(f)).sort();
  const outside = usedBy.filter(f => !ctx.changedPaths.has(f));
  const tests = users.filter(f => isTestPath(f) && ctx.changedPaths.has(f)).sort();
  const isNew = !a, isGone = !b;

  if (stage === 'test') {
    const tally = an => { let n = 0, t = 0, off = 0; for (let i = 0; i < (an?.body.length || 0); i++) { const x = an.body[i]; if (x.t !== 'id') continue; const at = an.body[i - 1]?.v === '@'; if (at && x.v === 'Test') t++; else if (at && (x.v === 'Ignore' || x.v === 'Disabled')) off++; else if (ASSERT_RE.test(x.v)) n++; } return { n, t, off }; };
    const x = tally(a), y = tally(b);
    if (isGone) add(strong, 'tests-weakened', `Fichier de tests supprimé (${plural(x.t, 'test')})`);
    else {
      if (y.off > x.off) add(strong, 'tests-weakened', 'Test désactivé');
      if (y.t < x.t) add(strong, 'tests-weakened', `${plural(x.t - y.t, 'test')} en moins`);
      else if (y.n < x.n) add(strong, 'tests-weakened', `${plural(x.n - y.n, 'assertion')} en moins`);
      // Same assertion, other literal: the expectation was adapted to the code.
      const shape = l => l.toks.map(t => (t.t === 'num' || t.t === 'str' || t.v === 'true' || t.v === 'false' ? '§' : t.v)).join(' ');
      const asserts = l => l.toks.some(t => t.t === 'id' && ASSERT_RE.test(t.v));
      if (minus.some(l => asserts(l) && plus.some(m => asserts(m) && shape(m) === shape(l)))) add(strong, 'expectation-changed', 'Valeur attendue modifiée dans une assertion existante');
      if (isNew) add(info, 'new-test', `Nouveau fichier de tests (${plural(y.t, 'test')})`);
      else if (!reasons.length) add(info, 'test', 'Tests complétés ou réorganisés');
    }
    return { reasons, stage, api, usedBy: [], tests: [] };
  }

  const pathWords = new Set(words(file.replace(/^.*\/(kotlin|java)\//, '')));
  const zone = SENSITIVE.find(w => pathWords.has(w));
  // A new type without any code (a model, a marker) has nothing to get wrong yet.
  const inert = isNew && !b.decls.some(d => d.kind === 'fun') && !plus.some(isControl);
  if (zone) add(inert ? weak : strong, 'sensitive', `Zone sensible (${zone})`);
  if (now.pkg.split('.').some(s => DOMAIN_RE.test(s)) || file.split('/').some(s => DOMAIN_RE.test(s))) add(inert ? weak : strong, 'domain', inert ? 'Nouveau modèle du domaine' : isNew ? 'Nouveau code dans le domaine métier' : 'Logique métier');
  if (/(^|\/)migrations?\//i.test(file) || /\bMigration\(/.test(plusText)) add(strong, 'migration', 'Migration de base de données');

  const seen = new Set();
  for (const [side, level, code, re, text] of PATTERNS) {
    const p = count(re, plusText), m = count(re, minusText);
    if (!(side === 'add' ? p > m : side === 'del' ? m > p && !isGone : p !== m) || seen.has(code)) continue;
    seen.add(code); add(level, code, text);
  }
  if (emptyCatches(b) > emptyCatches(a)) add(strong, 'swallowed', 'Exception avalée : `catch` vide');
  if (NETWORK_RE.test(plusText + '\n' + minusText)) add(weak, 'network-contract', 'Contrat réseau modifié');

  if (!isNew && !isGone) {
    const all = [...api.changed, ...api.removed];
    if (all.length && isPersisted(now)) add(strong, 'persisted', 'Format persisté ou échangé : les données existantes doivent rester lisibles');
    // Constructor changes ripple through DI and are caught by the compiler; a changed function is a changed promise.
    const hard = all.filter(d => d.kind !== 'class' && d.kind !== 'object');
    if (all.length) {
      const impact = usedBy.length ? `, ${plural(usedBy.length, 'fichier utilisateur', 'fichiers utilisateurs')}${outside.length ? ` dont ${outside.length} hors du diff` : ''}` : '';
      add(hard.length && usedBy.length && stage !== 'ui' && stage !== 'wiring' ? strong : weak, 'api', `Signature publique modifiée : ${nameList([...new Set((hard.length ? hard : all).map(d => d.path))])}${impact}`);
    } else if (usedBy.length >= MANY_USERS) add(strong, 'many-users', `Très utilisé : ${usedBy.length} fichiers en dépendent`);
    else if (usedBy.length >= SOME_USERS) add(weak, 'some-users', `Utilisé par ${usedBy.length} fichiers`);
  }
  const control = plus.some(isControl) || (!isNew && minus.some(isControl));
  const hasLogic = stage === 'logic' || stage === 'data' || stage === 'contract';
  if (!isGone) {
    if (control && !isNew) add(weak, 'control-flow', 'Condition ou boucle modifiée');
    if (!isNew && !control) {
      const blank = l => l.toks.map(t => (t.t === 'num' || t.v === 'true' || t.v === 'false' || /^[-+*/%]$/.test(t.v) ? '§' : t.v)).join(' ');
      if (minus.some(l => plus.some(m => blank(m) === blank(l)))) add(weak, 'constant', 'Constante ou opérateur modifié');
    }
    if (hasLogic && !tests.length && (plus.length || minus.length) && (!isNew || control)) add(weak, 'untested', "Aucun test du diff ne l'exerce");
    if (isNew) {
      const branches = plus.reduce((n, l) => n + l.toks.filter(t => ['if', 'when', 'for', 'while', 'catch', '&&', '||', '?:'].includes(t.v)).length, 0);
      if (branches >= 10) add(weak, 'complex', `Beaucoup de logique (${branches} branchements)`);
    }
    if (change.added + change.removed >= BIG_CHANGE) add(weak, 'big', `Gros changement (${change.added + change.removed} lignes)`);
  }
  for (const v of ctx.violations.get(file) || []) add(v.level, 'violation', v.text);

  if (!reasons.length) {
    if (isGone) add(info, 'removed', 'Fichier supprimé, sans utilisateur restant connu');
    else if (stage === 'wiring') add(info, 'wiring', 'Câblage : injection de dépendances');
    else if (stage === 'ui') add(info, 'ui', isNew ? "Nouvel élément d'interface" : 'Interface');
    else if (isNew) add(info, 'new', usedBy.length ? `Nouveau, utilisé par ${plural(usedBy.length, 'fichier')}` : 'Nouveau et isolé');
    else add(info, 'local', 'Changement local, sans condition ni signature publique modifiée');
  }
  return { reasons, stage, api, usedBy, outside, tests };
}

// ---------- everything else ----------
function otherReasons(change) {
  const f = change.path, reasons = [];
  const lines = op => change.hunks.flatMap(h => h.lines.filter(l => l.t === op).map(l => l.s.trim())).filter(Boolean);
  const kind = FILE_KINDS.find(([re]) => re.test(f) || (change.oldPath && re.test(change.oldPath)));
  if (!kind && DOC_RE.test(f) && (!change.oldPath || DOC_RE.test(change.oldPath))) return { reasons: [{ level: info, code: 'docs', text: 'Documentation' }], stage: 'other', mechanical: 'Documentation' };
  reasons.push(kind ? { level: kind[1], code: 'file-kind', text: kind[3] } : { level: info, code: 'unknown', text: 'Type de fichier non reconnu' });
  if (/\.gradle(\.kts)?$|\.toml$/.test(f)) {
    const old = new Set(lines('-')), fresh = lines('+').filter(l => !old.has(l) && !/^(\/\/|#)/.test(l) && DEP_RE.test(l));
    if (fresh.length) reasons.push({ level: strong, code: 'dependency', text: `Dépendance ou dépôt externe ajouté ou modifié : \`${fresh[0].slice(0, 80)}\`${fresh.length > 1 ? ` et ${fresh.length - 1} de plus` : ''}` });
  }
  if (!change.hunks.length && !change.binary && change.status === 'M') reasons.push({ level: weak, code: 'mode', text: 'Droits du fichier modifiés' });
  return { reasons, stage: kind ? kind[2] : 'other' };
}

/**
 * @param {object} o { changes, before, after } with before/after as [path, source] pairs,
 *   diff: result of diffGraphs, config: rules.triage, trusted: config comes from the base revision
 */
function triage({ changes, before: srcBefore, after: srcAfter, diff, config = {}, trusted = true }) {
  const memo = new Map();
  const before = buildSide(srcBefore, memo), after = buildSide(srcAfter, memo);
  pairMoves(changes, before, after);
  const pairs = changes.filter(c => c.oldPath && c.status !== 'D').map(c => [before.files.get(c.oldPath), after.files.get(c.path)]).filter(([a, b]) => a && b && !a.broken && !b.broken);
  const violations = new Map();
  const newViolations = (diff?.violations || []).filter(v => v.new);
  const ruled = new Set(newViolations.filter(v => v.rule !== 'cycle').map(v => v.edge));
  for (const v of newViolations) {
    for (const id of v.edges || [v.edge]) {
      const e = diff.edges[id];
      // In a cycle only the new links are to blame.
      if (v.rule === 'cycle' && e.status !== 'added') continue;
      // When a link of the cycle also breaks a rule, that link is the culprit; the others just close the loop.
      const level = v.rule === 'cycle' && v.edges.some(x => ruled.has(x)) && !ruled.has(id) ? weak : strong;
      const text = v.rule === 'cycle' ? (level === strong ? `Crée un cycle : ${v.why}` : `Fait partie d'un nouveau cycle : ${v.why}`) : `Règle violée : \`${e.from}\` → \`${e.to}\`${v.why ? `. ${v.why}` : ''}`;
      const build = e.gradle && !e.gradleBefore ? [diff.nodes[e.from].buildFile] : []; // declared, maybe not imported yet
      for (const f of new Set([...e.refs.map(r => r.file), ...build].filter(Boolean))) { if (!violations.has(f)) violations.set(f, []); if (!violations.get(f).some(x => x.text === text)) violations.get(f).push({ level, text }); }
    }
  }
  const ctx = {
    before, after, violations,
    renames: findRenames(pairs, before, after),
    projectPackages: new Set([...after.files.values()].map(a => a.pkg)),
    users: buildUsers(after), usersBefore: buildUsers(before),
    changedPaths: new Set(changes.flatMap(c => [c.path, c.oldPath]).filter(Boolean)),
  };
  const moduleOf = new Map();
  for (const n of Object.values(diff?.nodes || {})) for (const f of [...n.files, ...n.filesRemoved, n.buildFile]) moduleOf.set(f, n.id);
  const globs = k => (Array.isArray(config[k]) ? config[k] : []).map(globToRe);
  const forced = globs('read'), light = globs('skim'), generated = trusted ? globs('generated') : [];
  const hit = (res, c) => res.some(re => re.test(c.path) && (!c.oldPath || c.status === 'D' || re.test(c.oldPath)));

  const files = changes.map(c => {
    const kt = c.path.endsWith('.kt') && !c.binary;
    const a = c.oldPath ? before.files.get(c.oldPath) : null, b = c.status === 'D' ? null : after.files.get(c.path);
    let r, group = null, level = null;
    if (kt && (a || b)) {
      const proof = c.status !== 'A' && c.status !== 'D' ? proveMechanical(c, a, b, ctx) : null;
      const empty = !c.hunks.length && c.oldPath === c.path;
      if (proof?.group && !empty) {
        group = proof.group; level = 'mechanical';
        r = { reasons: [{ level: info, code: proof.code, text: proof.detail || proof.group }], stage: kotlinStage(c.path, b) };
      } else {
        r = kotlinReasons(c, a, b, ctx);
        if (proof?.rebound) {
          const x = proof.rebound.find(y => y.internal) || proof.rebound[0];
          r.reasons.unshift({ level: x.internal ? strong : weak, code: 'rebound', text: `\`${x.name}\` ne désigne plus la même chose : ${x.from ? `\`${x.from}\`` : 'non importé'} → ${x.to ? `\`${x.to}\`` : 'non importé'}` });
        }
        if ((a?.broken || b?.broken)) r.reasons.unshift({ level: strong, code: 'unparsed', text: "Code qu'archdiff n'a pas su analyser" });
      }
    } else {
      r = otherReasons(c);
      if (!r.mechanical) r.reasons.push(...(violations.get(c.path) || []).map(v => ({ level: v.level, code: 'violation', text: v.text })));
      if (r.mechanical) { group = r.mechanical; level = 'mechanical'; }
    }
    // Generated code: only what the base already declared as such.
    const wasGenerated = a && c.status !== 'A' && [...a.comments].slice(0, 3).some(t => GENERATED_RE.test(t.v)) && a.comments[0].line <= 5;
    if (hit(generated, c)) { level = 'mechanical'; group = 'Code généré'; r.reasons = [{ level: info, code: 'generated', text: 'Code généré (déclaré dans `rules.json`)' }]; }
    else if (wasGenerated && level !== 'mechanical') r.reasons.push({ level: info, code: 'generated', text: "Se dit généré : vérifie que c'est le générateur qui l'a modifié" });
    // An import is enough to break the architecture, however harmless the rest is.
    if (level === 'mechanical' && ctx.violations.has(c.path)) { r.reasons.unshift(...ctx.violations.get(c.path).map(v => ({ level: v.level, code: 'violation', text: v.text }))); level = null; group = null; }
    // Overrides everything, comments and generated code included.
    if (c.hunks.some(h => h.lines.some(l => l.t === '+' && INVISIBLE_RE.test(l.s)))) { r.reasons.unshift({ level: strong, code: 'invisible', text: 'Caractères invisibles : le code peut différer de ce que tu vois' }); level = null; group = null; }
    if (hit(forced, c)) { r.reasons.unshift({ level: strong, code: 'config', text: 'Toujours à lire (déclaré dans `rules.json`)' }); level = null; group = null; }
    if (!level) {
      const s = r.reasons.filter(x => x.level === strong).length, w = r.reasons.filter(x => x.level === weak).length;
      level = s || (w >= 2 && !hit(light, c)) ? 'read' : 'skim';
    }
    // What the change does comes before where it happens: only the first reason shows in the list.
    const rank = x => ({ strong: 0, weak: 2, info: 4 }[x.level] + (['domain', 'sensitive', 'many-users', 'some-users', 'file-kind'].includes(x.code) ? 1 : 0));
    r.reasons.sort((x, y) => rank(x) - rank(y));
    return {
      path: c.path, oldPath: c.oldPath && c.oldPath !== c.path ? c.oldPath : null, status: c.status, level, group, stage: r.stage,
      module: moduleOf.get(c.path) || null, reasons: r.reasons, added: c.added, removed: c.removed, binary: c.binary,
      api: r.api || { changed: [], removed: [], added: [] }, usedBy: r.usedBy || [], outside: (r.outside || []).length, tests: r.tests || [],
      fingerprint: c.fingerprint, hunks: c.hunks,
    };
  });
  // Riskiest first; then in the order that makes the change easiest to follow.
  const weight = f => f.reasons.reduce((n, x) => n + (x.code === 'violation' && x.level === strong ? 100 : x.level === strong ? 10 : x.level === weak ? 1 : 0), 0);
  files.sort((x, y) => LEVELS.indexOf(x.level) - LEVELS.indexOf(y.level)
    || (x.level === 'read' ? weight(y) - weight(x) : 0)
    || (x.group || '').localeCompare(y.group || '')
    || STAGES.indexOf(x.stage) - STAGES.indexOf(y.stage) || (x.path < y.path ? -1 : 1));
  const summary = {};
  for (const l of LEVELS) { const fs = files.filter(f => f.level === l); summary[l] = { files: fs.length, lines: fs.reduce((n, f) => n + f.added + f.removed, 0) }; }
  summary.total = { files: files.length, lines: files.reduce((n, f) => n + f.added + f.removed, 0) };
  return { summary, files };
}

/**
 * Git misses uncommitted moves (deleted + untracked) and renames inside tiny files:
 * pair files whose bodies are the same, up to renamed declarations. Ambiguous matches are left alone.
 */
function pairMoves(changes, before, after) {
  const usable = a => a && !a.broken && a.canon.length > 5;
  const gone = changes.filter(c => c.status === 'D' && usable(before.files.get(c.path)));
  if (!gone.length) return;
  const found = [];
  for (const c of changes) {
    const b = c.status === 'A' && after.files.get(c.path);
    if (!usable(b)) continue;
    const same = gone.filter(d => tokenMapping(before.files.get(d.path), b, before, after));
    if (same.length === 1) found.push([same[0], c]);
  }
  for (const [d, c] of found) {
    if (found.filter(([x]) => x === d).length > 1) continue;
    c.oldPath = d.path; c.status = 'R';
    c.hunks = [...d.hunks, ...c.hunks]; c.removed = d.removed;
    changes.splice(changes.indexOf(d), 1);
  }
}

module.exports = { triage, LEVELS };
