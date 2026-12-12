const test = require('node:test');
const assert = require('node:assert/strict');

const catalogPromise = import('../src/minecraft-item-catalog.mjs');

test('Minecraft item picker catalog contains unique, icon-backed vanilla items without air', async () => {
  const { MINECRAFT_PICKER_CATALOG, MINECRAFT_ITEM_BY_ID } = await catalogPromise;
  const { counts, atlas, items } = MINECRAFT_PICKER_CATALOG;

  assert.equal(counts.items, items.length);
  assert.equal(items.length, 1657);
  assert.equal(counts.blockItems + counts.itemsOnly, items.length);
  assert.equal(counts.blockItems, 1128);
  assert.equal(counts.itemsOnly, 529);
  assert.equal(counts.blocksWithoutItem, 157);
  assert.equal(MINECRAFT_PICKER_CATALOG.availabilitySnapshots.length, 28);
  assert.equal(MINECRAFT_ITEM_BY_ID.has('minecraft:air'), false);
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);
  assert.ok(items.every((item) => item.id.startsWith('minecraft:')));
  assert.ok(items.every((item) => item.name.length > 0 && item.nameEn.length > 0));
  assert.ok(items.every((item) => item.sprite >= 0 && item.sprite < atlas.spriteCount));
});

test('model-rendered block icons distinguish different shapes that reuse the same texture', async () => {
  const { findMinecraftCatalogEntry } = await catalogPromise;
  const planks = findMinecraftCatalogEntry('minecraft:oak_planks');
  const pressurePlate = findMinecraftCatalogEntry('minecraft:oak_pressure_plate');
  const slab = findMinecraftCatalogEntry('minecraft:oak_slab');
  const stairs = findMinecraftCatalogEntry('minecraft:oak_stairs');
  const button = findMinecraftCatalogEntry('minecraft:oak_button');

  assert.equal(planks.type, 'block');
  assert.equal(pressurePlate.type, 'block');
  assert.equal(slab.type, 'block');
  assert.equal(stairs.type, 'block');
  assert.equal(button.type, 'block');
  assert.equal(new Set([planks.sprite, pressurePlate.sprite, slab.sprite, stairs.sprite, button.sprite]).size, 5);
});

test('blocks, ordinary items, and common item tags have German and English names', async () => {
  const { findMinecraftCatalogEntry, getMinecraftCatalogEntryName, isMinecraftCatalogEntryAvailable } = await catalogPromise;
  const planks = findMinecraftCatalogEntry('minecraft:oak_planks');
  const sword = findMinecraftCatalogEntry('minecraft:diamond_sword');
  const planksTag = findMinecraftCatalogEntry('#minecraft:planks');

  assert.equal(planks.type, 'block');
  assert.equal(getMinecraftCatalogEntryName(planks, 'de'), 'Eichenholzbretter');
  assert.equal(getMinecraftCatalogEntryName(planks, 'en'), 'Oak Planks');
  assert.equal(sword.type, 'item');
  assert.equal(getMinecraftCatalogEntryName(sword, 'en'), 'Diamond Sword');
  assert.equal(planksTag.sampleItem, 'minecraft:oak_planks');
  assert.equal(getMinecraftCatalogEntryName(planksTag, 'de'), 'Bretter');
  assert.equal(getMinecraftCatalogEntryName(planksTag, 'en'), 'Planks');
  assert.equal(isMinecraftCatalogEntryAvailable(findMinecraftCatalogEntry('minecraft:honeycomb'), '1.14'), false);
  assert.equal(isMinecraftCatalogEntryAvailable(findMinecraftCatalogEntry('minecraft:honeycomb'), '1.15'), true);
  assert.equal(findMinecraftCatalogEntry('minecraft:black_bundle').introducedIn, '1.21.2');
  assert.equal(isMinecraftCatalogEntryAvailable(findMinecraftCatalogEntry('minecraft:black_bundle'), '1.21.1'), false);
  assert.equal(isMinecraftCatalogEntryAvailable(findMinecraftCatalogEntry('minecraft:black_bundle'), '1.21.2'), true);
  assert.equal(isMinecraftCatalogEntryAvailable(findMinecraftCatalogEntry('minecraft:copper_golem_statue'), '1.21.8'), false);
  assert.equal(isMinecraftCatalogEntryAvailable(findMinecraftCatalogEntry('minecraft:copper_golem_statue'), '1.21.9'), true);
  assert.equal(isMinecraftCatalogEntryAvailable(findMinecraftCatalogEntry('minecraft:stone'), '26.4'), false);
});

test('manual recipe IDs keep mod namespaces and known tags but reject invalid vanilla entries', async () => {
  const { validateMinecraftCatalogRecipes } = await catalogPromise;
  const recipe = (ingredient, result = 'minecraft:stone') => ({ id: 'catalog_check', ingredients: [ingredient], resultId: result });

  assert.doesNotThrow(() => validateMinecraftCatalogRecipes([recipe('#minecraft:planks', 'minecraft:diamond_sword')], '1.14'));
  assert.doesNotThrow(() => validateMinecraftCatalogRecipes([recipe('modid:custom_component', 'modid:custom_result')], '1.20.6'));
  assert.throws(() => validateMinecraftCatalogRecipes([recipe('minecraft:honeycomb')], '1.14'), /erst ab Minecraft 1\.15/);
  assert.throws(() => validateMinecraftCatalogRecipes([recipe('minecraft:air')], '26.3'), /kein bekanntes Vanilla-Item/);
  assert.throws(() => validateMinecraftCatalogRecipes([recipe('#minecraft:unknown_tag')], '26.3'), /kein bekanntes Vanilla-Item oder Item-Tag/);
  assert.throws(() => validateMinecraftCatalogRecipes([recipe('minecraft:stone', 'minecraft:unknown_item')], '26.3'), /kein bekanntes Vanilla-Item/);
  assert.throws(() => validateMinecraftCatalogRecipes([recipe('minecraft:stone')], '26.4'), /reicht bis Minecraft 26\.3/);
  assert.throws(() => validateMinecraftCatalogRecipes([recipe('minecraft:stone')], 'next'), /kann nicht mit dem Vanilla-Katalog abgeglichen werden/);
});
