#!/usr/bin/env node
// Builds a fictional multi-module Android app ("Voyage", travel booking) in a throwaway Git repo:
// ~30 Gradle modules (app, core:*, feature:*:api / feature:*:impl), then a "PR" commit that
// touches two features and adds two dependencies the rules forbid.
// Usage: node examples/multimodule.js [--serve]   (default: exports multimodule.html)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archdiff-multimodule-'));
const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
const P = 'fr.voyage';
const write = (rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const cap = s => s[0].toUpperCase() + s.slice(1);
const pkgOf = m => `${P}.${m.split(':').map(s => s.replace(/-/g, '')).join('.')}`;
const dirOf = m => m.split(':').join('/');
const accessor = m => 'projects.' + m.split(':').map(s => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase())).join('.');

const CORE = ['model', 'common', 'network', 'database', 'datastore', 'data', 'domain', 'designsystem', 'ui', 'analytics', 'testing'];
const FEATURES = ['home', 'search', 'booking', 'cart', 'checkout', 'profile', 'settings', 'trips', 'notifications'];
const coreDeps = {
  common: [], model: [], network: ['common', 'model'], database: ['model'], datastore: ['model'],
  data: ['network', 'database', 'datastore', 'common', 'model'], domain: ['data', 'model'],
  designsystem: [], ui: ['designsystem', 'model'], analytics: ['common'], testing: ['data', 'model'],
};

function buildFile(deps) {
  return `plugins {\n    id("voyage.android.library")\n}\n\ndependencies {\n${deps.map(d => `    implementation(${accessor(d)})`).join('\n')}\n}\n`;
}

function coreModule(name) {
  const m = `core:${name}`, pkg = pkgOf(m), C = cap(name);
  const imports = coreDeps[name].map(d => `import ${pkgOf('core:' + d)}.${cap(d)}Api`);
  write(`${dirOf(m)}/build.gradle.kts`, buildFile(coreDeps[name].map(d => 'core:' + d)));
  write(`${dirOf(m)}/src/main/kotlin/${pkg.replace(/\./g, '/')}/${C}Api.kt`,
    `package ${pkg}\n\n${imports.join('\n')}\n\ninterface ${C}Api {\n    fun ping(): Boolean\n}\n\nclass Default${C}(${coreDeps[name].map(d => `private val ${d}: ${cap(d)}Api`).join(', ')}) : ${C}Api {\n    override fun ping() = true\n}\n`);
}

function featureModules(f, extra = {}) {
  const api = `feature:${f}:api`, impl = `feature:${f}:impl`, F = cap(f);
  write(`${dirOf(api)}/build.gradle.kts`, buildFile(['core:model']));
  write(`${dirOf(api)}/src/main/kotlin/${pkgOf(api).replace(/\./g, '/')}/${F}Route.kt`,
    `package ${pkgOf(api)}\n\nimport ${pkgOf('core:model')}.ModelApi\n\nobject ${F}Route {\n    const val path = "${f}"\n}\n\ninterface ${F}Navigator {\n    fun open${F}()\n}\n`);
  const deps = ['core:domain', 'core:ui', 'core:designsystem', 'core:analytics', api, ...(extra.deps || [])];
  write(`${dirOf(impl)}/build.gradle.kts`, buildFile(deps));
  const vmBody = extra.vmBody || `    var loading: Boolean = false\n        private set\n\n    fun load() {\n        loading = true\n    }\n`;
  write(`${dirOf(impl)}/src/main/kotlin/${pkgOf(impl).replace(/\./g, '/')}/${F}ViewModel.kt`,
    `package ${pkgOf(impl)}\n\nimport ${pkgOf('core:domain')}.DomainApi\nimport ${pkgOf('core:analytics')}.AnalyticsApi\n${(extra.imports || []).join('\n')}\n\nclass ${F}ViewModel(\n    private val domain: DomainApi,\n    private val analytics: AnalyticsApi,\n) {\n${vmBody}}\n`);
  write(`${dirOf(impl)}/src/main/kotlin/${pkgOf(impl).replace(/\./g, '/')}/${F}Screen.kt`,
    `package ${pkgOf(impl)}\n\nimport ${pkgOf(api)}.${F}Route\nimport ${pkgOf('core:ui')}.UiApi\nimport ${pkgOf('core:designsystem')}.DesignsystemApi\n\n@Composable\nfun ${F}Screen(viewModel: ${F}ViewModel) {\n    Text(${F}Route.path)\n}\n`);
}

function settings(features) {
  const mods = ['app', ...CORE.map(c => 'core:' + c), ...features.flatMap(f => [`feature:${f}:api`, `feature:${f}:impl`])];
  write('settings.gradle.kts', `rootProject.name = "voyage"\nenableFeaturePreview("TYPESAFE_PROJECT_ACCESSORS")\n\n${mods.map(m => `include(":${m}")`).join('\n')}\n`);
  write('app/build.gradle.kts', `plugins {\n    id("voyage.android.application")\n}\n\ndependencies {\n${features.map(f => `    implementation(project(":feature:${f}:impl"))`).join('\n')}\n    implementation(projects.core.designsystem)\n}\n`);
  write(`app/src/main/kotlin/${P.replace(/\./g, '/')}/MainActivity.kt`,
    `package ${P}\n\n${features.map(f => `import ${pkgOf(`feature:${f}:impl`)}.${cap(f)}Screen`).join('\n')}\n\nclass MainActivity {\n    fun routes() = listOf(${features.map(f => `"${f}"`).join(', ')})\n}\n`);
}

git('init', '-q', '-b', 'main');
git('config', 'user.email', 'demo@archdiff'); git('config', 'user.name', 'archdiff demo');
CORE.forEach(coreModule);
FEATURES.forEach(f => featureModules(f));
settings(FEATURES);
write('.archdiff/rules.json', JSON.stringify({ forbid: [
  { from: 'feature:*:impl', to: 'feature:*:impl', why: "Une feature ne dépend que de l'api d'une autre feature" },
  { from: 'core:*', to: 'feature:*', why: 'Le cœur ne connaît pas les features' },
  { from: 'core:domain', to: 'core:database', why: 'Le domaine passe par core:data' },
] }, null, 2) + '\n');
git('add', '-A'); git('commit', '-qm', 'Voyage : 29 modules');
git('checkout', '-q', '-b', 'feature/promo-code');

// --- the "PR": promo codes at checkout, written a bit fast ---
featureModules('checkout', {
  deps: ['feature:cart:impl'],
  imports: [`import ${pkgOf('feature:cart:impl')}.CartViewModel`],
  vmBody: `    var loading: Boolean = false\n        private set\n    var promoCode: String? = null\n        private set\n\n    fun load(cart: CartViewModel) {\n        loading = true\n        cart.load()\n    }\n\n    fun applyPromo(code: String): Boolean {\n        promoCode = code.trim().uppercase()\n        return promoCode!!.length == 8\n    }\n`,
});
const dom = pkgOf('core:domain');
write(`core/domain/build.gradle.kts`, buildFile(['core:data', 'core:model', 'core:database']));
write(`core/domain/src/main/kotlin/${dom.replace(/\./g, '/')}/PromoRules.kt`,
  `package ${dom}\n\nimport ${pkgOf('core:database')}.DatabaseApi\n\nclass PromoRules(private val db: DatabaseApi) {\n    fun isValid(code: String): Boolean = code.length == 8\n}\n`);
// …and changes a core API that every feature uses.
write(`core/domain/src/main/kotlin/${dom.replace(/\./g, '/')}/DomainApi.kt`,
  `package ${dom}\n\nimport ${pkgOf('core:data')}.DataApi\nimport ${pkgOf('core:model')}.ModelApi\n\ninterface DomainApi {\n    fun ping(timeoutMs: Long): Boolean\n    fun promoRules(): PromoRules\n}\n\nclass DefaultDomain(private val data: DataApi, private val model: ModelApi, private val promo: PromoRules) : DomainApi {\n    override fun ping(timeoutMs: Long) = true\n    override fun promoRules() = promo\n}\n`);
git('add', '-A'); git('commit', '-qm', 'Codes promo au paiement');

const cli = path.join(__dirname, '..', 'bin', 'archdiff.js');
console.log(`Projet multi-modules : ${dir}`);
const args = process.argv.includes('--serve') ? ['pr', '--repo', dir] : ['export', 'main', 'HEAD', '--repo', dir, '-o', path.resolve('multimodule.html')];
execFileSync(process.execPath, [cli, ...args], { stdio: 'inherit' });
