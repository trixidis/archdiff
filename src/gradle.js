// Gradle multi-module structure: modules from settings.gradle(.kts), project dependencies from
// each module's build.gradle(.kts). Regex-based, covers the usual forms:
//   include(":core:data", ":feature:foo")   include ':app'
//   project(":core:data").projectDir = file("libs/data")
//   implementation(project(":core:data"))   implementation(projects.core.data)   api project(':x')
'use strict';

const SETTINGS = ['settings.gradle.kts', 'settings.gradle'];

function stripComments(t) {
  return t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
}

/** @returns {{path: string, dir: string}[]} modules declared in settings, with their directory. */
function parseSettings(text) {
  const t = stripComments(text);
  const paths = new Set();
  const incRe = /\binclude\s*\(?([^\n)]*)\)?/g;
  let m;
  while ((m = incRe.exec(t))) {
    if (/^\s*Build/.test(t.slice(m.index + 7, m.index + 13))) continue; // includeBuild
    for (const q of m[1].matchAll(/["']([^"']+)["']/g)) {
      const p = q[1].startsWith(':') ? q[1] : ':' + q[1];
      if (/^:[\w.:-]+$/.test(p)) paths.add(p);
    }
  }
  const dirs = {};
  const dirRe = /project\(\s*["'](:?[^"']+)["']\s*\)\.projectDir\s*=\s*(?:file|File)\(\s*(?:rootDir\s*,\s*)?["']([^"']+)["']\s*\)/g;
  while ((m = dirRe.exec(t))) dirs[m[1].startsWith(':') ? m[1] : ':' + m[1]] = m[2].replace(/^\.\//, '').replace(/\/$/, '');
  return [...paths].map(p => ({ path: p, dir: dirs[p] || p.slice(1).replace(/:/g, '/') }));
}

const camel = s => s.replace(/[-_]+([a-zA-Z0-9])/g, (_, c) => c.toUpperCase());
/** Type-safe accessor for a module path: ':core:data-test' -> 'core.dataTest'. */
const accessorOf = p => p.slice(1).split(':').map(camel).join('.');

/**
 * @param {string} text build file contents
 * @param {Map<string,string>} byAccessor accessor -> module path
 * @returns {{to: string, config: string, test: boolean}[]}
 */
function parseBuildDeps(text, byAccessor, known) {
  const t = stripComments(text);
  const out = [];
  const add = (config, to) => {
    if (!to || !known.has(to)) return;
    out.push({ to, config, test: /test|benchmark/i.test(config) });
  };
  const res = [
    [/(\w+)\s*\(\s*project\(\s*(?:path\s*=\s*)?["'](:[^"']+)["']/g, (m) => add(m[1], m[2])],
    [/(\w+)\s+project\(\s*(?:path\s*:\s*)?["'](:[^"']+)["']/g, (m) => add(m[1], m[2])],
    [/(\w+)\s*\(\s*projects\.([\w.]+)/g, (m) => add(m[1], byAccessor.get(m[2]))],
    [/(\w+)\s+projects\.([\w.]+)/g, (m) => add(m[1], byAccessor.get(m[2]))],
  ];
  for (const [re, fn] of res) { let m; while ((m = re.exec(t))) fn(m); }
  return out;
}

/**
 * Reads the module structure at a revision.
 * @param {(path: string) => string|null} readFile
 * @param {string[]} allPaths every file path at that revision
 * @returns {null | {modules: {path, dir, buildFile, deps}[], moduleOf: (file) => string|null}}
 */
function readGradleProject(readFile, allPaths) {
  const settingsPath = SETTINGS.find(s => allPaths.includes(s));
  if (!settingsPath) return null;
  const mods = parseSettings(readFile(settingsPath) || '');
  if (mods.length < 2) return null;
  const known = new Set(mods.map(m => m.path));
  const byAccessor = new Map(mods.map(m => [accessorOf(m.path), m.path]));
  const pathSet = new Set(allPaths);
  for (const m of mods) {
    m.buildFile = [`${m.dir}/build.gradle.kts`, `${m.dir}/build.gradle`].find(f => pathSet.has(f)) || null;
    const text = m.buildFile ? readFile(m.buildFile) : null;
    m.buildText = text;
    m.deps = text ? parseBuildDeps(text, byAccessor, known).filter(d => d.to !== m.path) : [];
  }
  // Longest directory first, so ':feature:foo:impl' wins over ':feature:foo'.
  const sorted = [...mods].sort((a, b) => b.dir.length - a.dir.length);
  const moduleOf = file => {
    const hit = sorted.find(m => file.startsWith(m.dir + '/'));
    return hit ? hit.path : null;
  };
  return { modules: mods, moduleOf, settingsPath };
}

module.exports = { parseSettings, parseBuildDeps, readGradleProject, accessorOf };
