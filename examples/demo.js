#!/usr/bin/env node
// Builds a small fictional Kotlin app ("Pantry", a grocery list) in a throwaway Git repo,
// with two commits: a clean layered base, then the kind of pull request an agent writes: a feature
// that breaks two layers, a rename, a reformat, a move... and a few lines that deserve attention.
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
    // Paths starting with / are relative to the repository, the others to the main sources.
    const p = f[0] === '/' ? path.join(dir, f) : path.join(dir, 'app/src/main/kotlin', f);
    if (src === null) { fs.rmSync(p); continue; }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, src);
  }
};
const P = 'fr.pantry';

git('init', '-q', '-b', 'main');
git('config', 'user.email', 'demo@archdiff'); git('config', 'user.name', 'archdiff demo');

// --- commit 1: clean architecture ---
write({
  'domain/model/Item.kt': `package ${P}.domain.model

data class Item(
    val id: Long,
    val name: String,
    val quantity: Int = 1,
    val checked: Boolean = false,
)
`,
  'domain/repository/ItemRepository.kt': `package ${P}.domain.repository

import ${P}.domain.model.Item
import kotlinx.coroutines.flow.Flow

interface ItemRepository {
    fun observeItems(): Flow<List<Item>>
    suspend fun add(item: Item)
    suspend fun toggle(id: Long)
}
`,
  'domain/usecase/AddItem.kt': `package ${P}.domain.usecase

import ${P}.domain.model.Item
import ${P}.domain.repository.ItemRepository

class AddItem(private val repository: ItemRepository) {
    suspend operator fun invoke(name: String, quantity: Int = 1) {
        require(name.isNotBlank())
        repository.add(Item(id = 0, name = name.trim(), quantity = quantity))
    }
}
`,
  'domain/usecase/ListItems.kt': `package ${P}.domain.usecase

import ${P}.domain.model.Item
import ${P}.domain.repository.ItemRepository
import kotlinx.coroutines.flow.Flow

class ListItems(private val repository: ItemRepository) {
    operator fun invoke(): Flow<List<Item>> = repository.observeItems()
}
`,
  'data/local/ItemDao.kt': `package ${P}.data.local

interface ItemDao {
    fun all(): List<ItemEntity>
    fun insert(entity: ItemEntity)
    fun setChecked(id: Long, checked: Boolean)
}

data class ItemEntity(val id: Long, val name: String, val quantity: Int, val checked: Boolean)
`,
  'data/repository/ItemRepositoryImpl.kt': `package ${P}.data.repository

import ${P}.data.local.ItemDao
import ${P}.data.local.ItemEntity
import ${P}.domain.model.Item
import ${P}.domain.repository.ItemRepository
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow

class ItemRepositoryImpl(private val dao: ItemDao) : ItemRepository {

    override fun observeItems(): Flow<List<Item>> = flow {
        emit(dao.all().map { it.toDomain() })
    }

    override suspend fun add(item: Item) {
        dao.insert(ItemEntity(item.id, item.name, item.quantity, item.checked))
    }

    override suspend fun toggle(id: Long) {
        val current = dao.all().first { it.id == id }
        dao.setChecked(id, !current.checked)
    }

    private fun ItemEntity.toDomain() = Item(id, name, quantity, checked)
}
`,
  'presentation/list/ListViewModel.kt': `package ${P}.presentation.list

import ${P}.domain.model.Item
import ${P}.domain.usecase.AddItem
import ${P}.domain.usecase.ListItems

data class ListState(val items: List<Item> = emptyList(), val loading: Boolean = true)

class ListViewModel(
    private val listItems: ListItems,
    private val addItem: AddItem,
) : ViewModel() {

    var state: ListState = ListState()
        private set

    fun onAdd(name: String) {
        viewModelScope.launch { addItem(name) }
    }

    fun onRefresh() {
        viewModelScope.launch {
            listItems().collect { state = ListState(items = it, loading = false) }
        }
    }
}
`,
  'ui/list/ListScreen.kt': `package ${P}.ui.list

import ${P}.presentation.list.ListViewModel
import ${P}.ui.components.ItemRow
import ${P}.ui.theme.PantryTheme

@Composable
fun ListScreen(viewModel: ListViewModel) {
    PantryTheme {
        LazyColumn {
            items(viewModel.state.items) { ItemRow(it) }
        }
    }
}
`,
  'ui/components/ItemRow.kt': `package ${P}.ui.components

import ${P}.domain.model.Item

@Composable
fun ItemRow(item: Item, onToggle: () -> Unit = {}) {
    Row { Checkbox(item.checked, { onToggle() }); Text(item.name) }
}
`,
  'ui/theme/Theme.kt': `package ${P}.ui.theme

@Composable
fun PantryTheme(content: @Composable () -> Unit) = MaterialTheme(content = content)
`,
  'di/AppModule.kt': `package ${P}.di

import ${P}.data.repository.ItemRepositoryImpl
import ${P}.domain.repository.ItemRepository
import ${P}.presentation.list.ListViewModel

val appModule = module {
    single<ItemRepository> { ItemRepositoryImpl(get()) }
    viewModel { ListViewModel(get(), get()) }
}
`,
});
const screens = ['Home', 'Settings', 'About', 'Recipes', 'Stores'];
const total = guard => `package ${P}.domain.usecase

import ${P}.domain.model.Item

class ComputeTotal(private val priceOf: (Item) -> Int) {
    operator fun invoke(items: List<Item>, discount: Int): Int {
${guard}        val total = items.sumOf { priceOf(it) * it.quantity }
        return total - total * discount / 100
    }
}
`;
const totalTest = more => `package ${P}.domain.usecase

class ComputeTotalTest {
    private val total = ComputeTotal { 100 }

    @Test
    fun applies_discount() {
        assertEquals(90, total(listOf(Item(1, "Lait")), discount = 10))
    }
${more}}
`;
const sync = body => `package ${P}.data.sync

import ${P}.domain.repository.ItemRepository

class SyncEngine(private val items: ItemRepository) {
    suspend fun sync(maxRetries: Int = 3) {
        repeat(maxRetries) { attempt ->
${body}            delay(1000L * attempt)
        }
    }
}
`;
const cache = pkg => `package ${P}.${pkg}

class PriceCache {
    private val entries = LinkedHashMap<String, Int>()
    fun get(id: String): Int? = entries[id]
    fun put(id: String, price: Int) { entries[id] = price }
}
`;
write({
  ...Object.fromEntries(screens.map(n => [`ui/screens/${n}Screen.kt`, `package ${P}.ui.screens\n\nimport ${P}.ui.theme.PantryTheme\n\n@Composable\nfun ${n}Screen() {\n    PantryTheme { Text("${n}") }\n}\n`])),
  'domain/usecase/ComputeTotal.kt': total('        require(discount in 0..100) { "remise invalide" }\n'),
  '/app/src/test/kotlin/domain/ComputeTotalTest.kt': totalTest('\n    @Test\n    fun rejects_invalid_discount() {\n        assertFailsWith<IllegalArgumentException> { total(emptyList(), discount = 120) }\n    }\n'),
  'data/sync/SyncEngine.kt': sync('            if (items.push()) return\n'),
  'data/local/PriceCache.kt': cache('data.local'),
  'ui/format/PriceFormatter.kt': `package ${P}.ui.format\n\nclass PriceFormatter {\n    fun format(cents: Int): String = "\${cents / 100} €"\n}\n`,
  '/app/build.gradle.kts': 'dependencies {\n    implementation(project(":core"))\n}\n',
  '/README.md': '# Pantry\n',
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
  'domain/model/Item.kt': `package ${P}.domain.model

data class Item(
    val id: Long,
    val name: String,
    val quantity: Int = 1,
    val checked: Boolean = false,
    val barcode: String? = null,
)
`,
  'domain/usecase/ScanItem.kt': `package ${P}.domain.usecase

import ${P}.data.remote.ProductApi
import ${P}.domain.model.Item
import ${P}.domain.repository.ItemRepository

class ScanItem(
    private val repository: ItemRepository,
    private val api: ProductApi,
) {
    suspend operator fun invoke(barcode: String): Item {
        val product = api.lookup(barcode)
        val item = Item(id = 0, name = product.name, barcode = barcode)
        repository.add(item)
        return item
    }
}
`,
  'domain/usecase/AddItem.kt': `package ${P}.domain.usecase

import ${P}.domain.model.Item
import ${P}.domain.repository.ItemRepository

class AddItem(private val repository: ItemRepository) {
    suspend operator fun invoke(name: String, quantity: Int = 1, barcode: String? = null) {
        require(name.isNotBlank())
        require(quantity > 0)
        repository.add(Item(id = 0, name = name.trim(), quantity = quantity, barcode = barcode))
    }
}
`,
  'data/remote/ProductApi.kt': `package ${P}.data.remote

import ${P}.ui.scan.CameraPermission

data class Product(val name: String, val brand: String?)

class ProductApi(private val client: HttpClient) {
    suspend fun lookup(barcode: String): Product {
        if (!CameraPermission.granted) error("camera")
        return client.get("https://world.openfoodfacts.org/api/v2/product/$barcode").body()
    }
}
`,
  'data/repository/ItemRepositoryImpl.kt': `package ${P}.data.repository

import ${P}.data.local.ItemDao
import ${P}.data.local.ItemEntity
import ${P}.domain.model.Item
import ${P}.domain.repository.ItemRepository
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow

class ItemRepositoryImpl(private val dao: ItemDao) : ItemRepository {

    private val cache = mutableMapOf<Long, Item>()

    override fun observeItems(): Flow<List<Item>> = flow {
        val items = dao.all().map { it.toDomain() }
        items.forEach { cache[it.id] = it }
        emit(items)
    }

    override suspend fun add(item: Item) {
        dao.insert(ItemEntity(item.id, item.name, item.quantity, item.checked))
    }

    override suspend fun toggle(id: Long) {
        val current = dao.all().first { it.id == id }
        dao.setChecked(id, !current.checked)
    }

    private fun ItemEntity.toDomain() = Item(id, name, quantity, checked)
}
`,
  'presentation/list/ListViewModel.kt': `package ${P}.presentation.list

import ${P}.domain.model.Item
import ${P}.domain.usecase.AddItem
import ${P}.domain.usecase.ListItems

data class ListState(val items: List<Item> = emptyList(), val loading: Boolean = true, val error: String? = null)

class ListViewModel(
    private val listItems: ListItems,
    private val addItem: AddItem,
) : ViewModel() {

    var state: ListState = ListState()
        private set

    fun onAdd(name: String, quantity: Int) {
        viewModelScope.launch {
            runCatching { addItem(name, quantity) }
                .onFailure { state = state.copy(error = it.message) }
        }
    }

    fun onRefresh() {
        viewModelScope.launch {
            listItems().collect { state = ListState(items = it, loading = false) }
        }
    }

    fun onErrorShown() {
        state = state.copy(error = null)
    }
}
`,
  'presentation/scan/ScanViewModel.kt': `package ${P}.presentation.scan

import ${P}.domain.usecase.ScanItem

class ScanViewModel(private val scanItem: ScanItem) : ViewModel() {
    var lastScanned: String? = null
        private set

    fun onBarcode(code: String) {
        viewModelScope.launch { lastScanned = scanItem(code).name }
    }
}
`,
  'ui/scan/ScanScreen.kt': `package ${P}.ui.scan

import ${P}.presentation.scan.ScanViewModel
import ${P}.ui.theme.PantryTheme

@Composable
fun ScanScreen(viewModel: ScanViewModel) {
    PantryTheme { CameraPreview(onBarcode = viewModel::onBarcode) }
}
`,
  'ui/scan/CameraPermission.kt': `package ${P}.ui.scan

object CameraPermission {
    var granted: Boolean = false
}
`,
  'di/AppModule.kt': `package ${P}.di

import ${P}.data.remote.ProductApi
import ${P}.data.repository.ItemRepositoryImpl
import ${P}.domain.repository.ItemRepository
import ${P}.presentation.list.ListViewModel
import ${P}.presentation.scan.ScanViewModel

val appModule = module {
    single<ItemRepository> { ItemRepositoryImpl(get()) }
    single { ProductApi(get()) }
    viewModel { ListViewModel(get(), get()) }
    viewModel { ScanViewModel(get()) }
}
`,
});
// Looks like clean-up, is not: a guard and its test are gone, an exception is swallowed.
// The rest is noise: a rename across the UI, a move, a reformat.
write({
  'domain/usecase/ComputeTotal.kt': total(''),
  '/app/src/test/kotlin/domain/ComputeTotalTest.kt': totalTest(''),
  'data/sync/SyncEngine.kt': sync('            try {\n                if (items.push()) return\n            } catch (e: Exception) {\n            }\n'),
  'data/local/PriceCache.kt': null,
  'data/cache/PriceCache.kt': cache('data.cache'),
  'ui/format/PriceFormatter.kt': `package ${P}.ui.format\n\n/** Affiche un prix en euros. */\nclass PriceFormatter {\n\n    fun format(\n        cents: Int,\n    ): String = "\${cents / 100} €"\n}\n`,
  '/app/build.gradle.kts': 'dependencies {\n    implementation(project(":core"))\n    implementation("com.example.barcode:scanner:2.1.0")\n}\n',
  '/README.md': '# Pantry\n\nScanne un code-barres pour ajouter un produit.\n',
});
for (const f of fs.readdirSync(path.join(dir, 'app/src/main/kotlin/ui'), { recursive: true })) {
  const p = path.join(dir, 'app/src/main/kotlin/ui', f);
  if (f.endsWith('.kt')) fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replaceAll('PantryTheme', 'AppTheme'));
}
git('add', '-A'); git('commit', '-qm', 'Ajout du scan de code-barres');

const cli = path.join(__dirname, '..', 'bin', 'archdiff.js');
const serve = process.argv.includes('--serve');
const args = serve ? ['serve', 'HEAD~1', 'HEAD', '--repo', dir] : ['export', 'HEAD~1', 'HEAD', '--repo', dir, '-o', path.resolve('demo.html')];
console.log(`Dépôt de démo : ${dir}`);
// The CLI already printed its own error, if any.
try { execFileSync(process.execPath, [cli, ...args, ...process.argv.slice(2).filter(a => a !== '--serve')], { stdio: 'inherit' }); } catch (e) { process.exitCode = e.status || 1; }
