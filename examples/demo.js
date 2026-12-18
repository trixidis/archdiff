#!/usr/bin/env node
// Builds a small fictional Kotlin app ("Pantry", a grocery list) in a throwaway Git repo,
// with two commits: a clean layered base, then a feature that adds a layer violation.
// Usage: node examples/demo.js [--serve]   (default: exports demo.html)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archdiff-demo-'));
const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
const write = (files) => {
  for (const [f, src] of Object.entries(files)) {
    const p = path.join(dir, 'app/src/main/kotlin', f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, src);
  }
};
const kt = (pkg, imports, body = 'class Placeholder') =>
  `package fr.pantry.${pkg}\n\n${imports.map(i => `import fr.pantry.${i}`).join('\n')}\n\n${body}\n`;

git('init', '-q', '-b', 'main');
git('config', 'user.email', 'demo@archdiff'); git('config', 'user.name', 'archdiff demo');

// --- commit 1: clean architecture ---
write({
  'domain/model/Item.kt': kt('domain.model', []),
  'domain/model/Pantry.kt': kt('domain.model', []),
  'domain/repository/ItemRepository.kt': kt('domain.repository', ['domain.model.Item']),
  'domain/usecase/AddItem.kt': kt('domain.usecase', ['domain.model.Item', 'domain.repository.ItemRepository']),
  'domain/usecase/ListItems.kt': kt('domain.usecase', ['domain.model.Item', 'domain.repository.ItemRepository']),
  'data/local/ItemDao.kt': kt('data.local', []),
  'data/repository/ItemRepositoryImpl.kt': kt('data.repository', ['domain.repository.ItemRepository', 'domain.model.Item', 'data.local.ItemDao']),
  'presentation/list/ListViewModel.kt': kt('presentation.list', ['domain.usecase.ListItems', 'domain.usecase.AddItem', 'domain.model.Item']),
  'ui/list/ListScreen.kt': kt('ui.list', ['presentation.list.ListViewModel', 'ui.theme.PantryTheme', 'ui.components.ItemRow']),
  'ui/components/ItemRow.kt': kt('ui.components', ['domain.model.Item', 'ui.theme.PantryTheme']),
  'ui/theme/Theme.kt': kt('ui.theme', []),
  'di/AppModule.kt': kt('di', ['data.repository.ItemRepositoryImpl', 'domain.repository.ItemRepository', 'presentation.list.ListViewModel']),
});
fs.mkdirSync(path.join(dir, '.archdiff'));
fs.writeFileSync(path.join(dir, '.archdiff/rules.json'), JSON.stringify({ forbid: [
  { from: 'domain*', to: 'ui*', why: "Le domaine ne connaît pas l'UI" },
  { from: 'domain*', to: 'data*', why: "Le domaine ne dépend pas de l'implémentation" },
  { from: 'data*', to: 'ui*', why: "La couche data ne doit pas connaître l'UI" },
] }, null, 2));
git('add', '-A'); git('commit', '-qm', 'Liste de courses : base propre');

// --- commit 2: a "barcode scan" feature, written a bit hastily ---
write({
  'domain/model/Barcode.kt': kt('domain.model', []),
  'domain/usecase/ScanItem.kt': kt('domain.usecase', ['domain.model.Barcode', 'domain.repository.ItemRepository', 'data.remote.ProductApi']),
  'data/remote/ProductApi.kt': kt('data.remote', ['domain.model.Barcode', 'ui.scan.CameraPermission']),
  'presentation/scan/ScanViewModel.kt': kt('presentation.scan', ['domain.usecase.ScanItem']),
  'ui/scan/ScanScreen.kt': kt('ui.scan', ['presentation.scan.ScanViewModel', 'ui.theme.PantryTheme']),
  'ui/scan/CameraPermission.kt': kt('ui.scan', []),
  'di/AppModule.kt': kt('di', ['data.repository.ItemRepositoryImpl', 'data.remote.ProductApi', 'domain.repository.ItemRepository', 'presentation.list.ListViewModel', 'presentation.scan.ScanViewModel']),
});
git('add', '-A'); git('commit', '-qm', 'Ajout du scan de code-barres');

const cli = path.join(__dirname, '..', 'bin', 'archdiff.js');
const serve = process.argv.includes('--serve');
const args = serve ? ['serve', 'HEAD~1', 'HEAD', '--repo', dir] : ['export', 'HEAD~1', 'HEAD', '--repo', dir, '-o', path.resolve('demo.html')];
console.log(`Dépôt de démo : ${dir}`);
execFileSync(process.execPath, [cli, ...args], { stdio: 'inherit' });
