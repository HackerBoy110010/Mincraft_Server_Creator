const test = require('node:test');
const assert = require('node:assert/strict');

const builderPromise = import('../src/datapack-builder.mjs');

const beeRecipe = (overrides = {}) => ({
  id: 'full_beehive',
  type: 'shaped',
  ingredients: [
    '#minecraft:flowers', '#minecraft:flowers', '#minecraft:flowers',
    '#minecraft:flowers', 'minecraft:honeycomb', '#minecraft:flowers',
    '#minecraft:planks', '#minecraft:planks', '#minecraft:planks',
  ],
  resultId: 'minecraft:beehive',
  resultCount: 1,
  honeyLevel: 5,
  beeCount: 3,
  ...overrides,
});

function readStoredEntries(archive) {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const decoder = new TextDecoder();
  const entries = new Map();
  let offset = 0;
  while (offset + 4 <= archive.length && view.getUint32(offset, true) === 0x04034b50) {
    assert.equal(view.getUint16(offset + 8, true), 0, 'ZIP uses the supported store method');
    const compressedSize = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const name = decoder.decode(archive.subarray(nameStart, nameStart + nameLength));
    const data = archive.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, decoder.decode(data));
    offset = dataStart + compressedSize;
  }
  assert.equal(view.getUint32(offset, true), 0x02014b50, 'central directory follows the local file entries');
  const endOffset = archive.length - 22;
  assert.equal(view.getUint32(endOffset, true), 0x06054b50, 'archive has an end-of-central-directory record');
  assert.equal(view.getUint16(endOffset + 10, true), entries.size);
  return entries;
}

test('Minecraft 26.3 gets current pack metadata and a full beehive recipe', async () => {
  const { buildDatapackFiles, defaultPackFormat, createZip } = await builderPromise;
  assert.equal(defaultPackFormat('26.3'), '121.0');
  const files = buildDatapackFiles({
    namespace: 'Bee_Recipes',
    description: 'Blüten und Bienen',
    format: '121.0',
    version: '26.3',
    recipes: [beeRecipe()],
  });
  assert.deepEqual(files.map((entry) => entry.path), [
    'pack.mcmeta',
    'data/bee_recipes/recipe/full_beehive.json',
  ]);
  const metadata = JSON.parse(files[0].contents);
  assert.deepEqual(metadata.pack.min_format, [121, 0]);
  assert.deepEqual(metadata.pack.max_format, [121, 0]);

  const recipe = JSON.parse(files[1].contents);
  assert.deepEqual(recipe.pattern, ['AAA', 'ABA', 'CCC']);
  assert.deepEqual(recipe.key, {
    A: '#minecraft:flowers',
    B: 'minecraft:honeycomb',
    C: '#minecraft:planks',
  });
  assert.deepEqual(recipe.result, {
    id: 'minecraft:beehive',
    count: 1,
    components: {
      'minecraft:block_state': { honey_level: '5' },
      'minecraft:bees': Array.from({ length: 3 }, () => ({
        entity_data: { id: 'minecraft:bee' },
        ticks_in_hive: 0,
        min_ticks_in_hive: 600,
      })),
    },
  });

  const packed = readStoredEntries(createZip(files));
  assert.deepEqual([...packed.keys()], files.map((entry) => entry.path));
  assert.deepEqual(JSON.parse(packed.get('data/bee_recipes/recipe/full_beehive.json')), recipe);
});

test('chosen output quantity is exported and limited to Minecraft stack sizes', async () => {
  const { buildRecipeDocument } = await builderPromise;
  const recipe = beeRecipe({
    resultId: 'minecraft:stone',
    resultCount: 8,
    honeyLevel: 0,
    beeCount: 0,
  });

  assert.deepEqual(buildRecipeDocument(recipe, '1.20.4').document.result, { item: 'minecraft:stone', count: 8 });
  assert.deepEqual(buildRecipeDocument(recipe, '26.3').document.result, { id: 'minecraft:stone', count: 8 });
  assert.throws(() => buildRecipeDocument({ ...recipe, resultCount: 0 }, '26.3'), /zwischen 1 und 64/);
  assert.throws(() => buildRecipeDocument({ ...recipe, resultCount: 65 }, '26.3'), /zwischen 1 und 64/);
});

test('recipe JSON adapts ingredient and result formats to older Java versions', async () => {
  const { buildDatapackFiles, buildRecipeDocument } = await builderPromise;
  const old = buildDatapackFiles({
    namespace: 'legacy',
    description: 'Legacy recipes',
    format: '26',
    version: '1.20.4',
    recipes: [beeRecipe({ honeyLevel: 0, beeCount: 0 })],
  });
  assert.equal(old[1].path, 'data/legacy/recipes/full_beehive.json');
  const oldRecipe = JSON.parse(old[1].contents);
  assert.deepEqual(oldRecipe.result, { item: 'minecraft:beehive', count: 1 });
  assert.deepEqual(oldRecipe.key.A, { tag: 'minecraft:flowers' });

  const middle = buildDatapackFiles({
    namespace: 'legacy',
    description: '1.21.1 recipes',
    format: '48',
    version: '1.21.1',
    recipes: [beeRecipe({ honeyLevel: 0, beeCount: 0 })],
  });
  assert.equal(middle[1].path, 'data/legacy/recipe/full_beehive.json');
  assert.equal(JSON.parse(middle[1].contents).result.id, 'minecraft:beehive');
  assert.deepEqual(JSON.parse(middle[1].contents).key.A, { tag: 'minecraft:flowers' });

  assert.throws(() => buildRecipeDocument(beeRecipe(), '1.21.1'), /Bienen im Ergebnis benötigen Minecraft 1\.21\.2/);
});

test('shapeless recipes preserve duplicate ingredients and reject duplicate recipe IDs', async () => {
  const { buildDatapackFiles } = await builderPromise;
  const recipe = beeRecipe({
    type: 'shapeless',
    ingredients: ['honeycomb', 'minecraft:honeycomb', '', '', '', '', '', '', ''],
    resultId: 'honey_block',
    honeyLevel: 0,
    beeCount: 0,
  });
  const files = buildDatapackFiles({
    namespace: 'test', description: 'Shapeless', format: '121.0', version: '26.3', recipes: [recipe],
  });
  const json = JSON.parse(files[1].contents);
  assert.deepEqual(json.ingredients, ['minecraft:honeycomb', 'minecraft:honeycomb']);
  assert.equal(json.type, 'minecraft:crafting_shapeless');
  assert.throws(() => buildDatapackFiles({
    namespace: 'test', description: 'Duplicates', format: '121.0', version: '26.3', recipes: [recipe, recipe],
  }), /doppelt vorhanden/);
});

test('invalid ingredients, empty patterns, unsafe IDs, and unsupported bee components fail closed', async () => {
  const { buildDatapackFiles, validatePackName } = await builderPromise;
  assert.throws(() => validatePackName('../bad'), /Pack-Name/);
  assert.throws(() => buildDatapackFiles({
    namespace: 'test', description: 'Empty', format: '121.0', version: '26.3',
    recipes: [beeRecipe({ ingredients: Array(9).fill(''), honeyLevel: 0, beeCount: 0 })],
  }), /mindestens eine Zutat/);
  assert.throws(() => buildDatapackFiles({
    namespace: 'test', description: 'Bad ingredient', format: '121.0', version: '26.3',
    recipes: [beeRecipe({ ingredients: ['#minecraft:../outside', ...Array(8).fill('')], honeyLevel: 0, beeCount: 0 })],
  }), /Ungültiger Pfad/);
});
