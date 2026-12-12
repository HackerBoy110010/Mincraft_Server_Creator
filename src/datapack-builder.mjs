const namespacePattern = /^[a-z0-9_.-]+$/;
const resourcePathPattern = /^[a-z0-9/._-]+$/;
const recipeIdPattern = /^[a-z0-9_.-]+$/;
const packNamePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

function atLeast(version, minimum) {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  for (let index = 0; index < 3; index += 1) {
    if (parsed[index] !== minimum[index]) return parsed[index] > minimum[index];
  }
  return true;
}

export function recipeSchemaForVersion(version) {
  if (!parseVersion(version)) throw new Error(`Ungültige Minecraft-Version: ${String(version || 'leer')}`);
  return {
    recipeDirectory: atLeast(version, [1, 21, 0]) ? 'recipe' : 'recipes',
    resultKey: atLeast(version, [1, 20, 5]) ? 'id' : 'item',
    plainIngredients: atLeast(version, [1, 21, 2]),
    supportsItemComponents: atLeast(version, [1, 20, 5]),
    supportsBeeContents: atLeast(version, [1, 21, 2]),
    modernPackMetadata: atLeast(version, [1, 21, 9]),
  };
}

const knownPackFormats = new Map([
  ['26.3', '121.0'],
  ['26.2', '107.1'],
  ['26.1', '101.1'],
  ['1.21.11', '94.1'],
  ['1.21.10', '88.0'],
  ['1.21.9', '88.0'],
  ['1.21.8', '81'],
  ['1.21.7', '81'],
  ['1.21.6', '80'],
  ['1.21.5', '71'],
  ['1.21.4', '61'],
  ['1.21.3', '57'],
  ['1.21.2', '57'],
  ['1.21.1', '48'],
  ['1.21', '48'],
  ['1.20.6', '41'],
  ['1.20.5', '41'],
  ['1.20.4', '26'],
  ['1.20.3', '26'],
  ['1.20.2', '18'],
  ['1.20.1', '15'],
  ['1.20', '15'],
  ['1.19.4', '12'],
  ['1.19.3', '10'],
  ['1.19.2', '10'],
  ['1.19', '10'],
  ['1.18.2', '9'],
  ['1.18.1', '8'],
  ['1.18', '8'],
  ['1.17', '7'],
  ['1.16', '6'],
  ['1.15', '5'],
  ['1.13', '4'],
]);

export function defaultPackFormat(version) {
  const parsed = parseVersion(version);
  if (!parsed) return '';
  const [major, minor, patch] = parsed;
  const normalized = major >= 2
    ? `${major}.${minor}`
    : patch > 0
      ? `${major}.${minor}.${patch}`
      : `${major}.${minor}`;
  return knownPackFormats.get(normalized) || '';
}

export function normalizeResourceIdentifier(value, { allowTag = false } = {}) {
  if (typeof value !== 'string') throw new Error('Ein Item oder Item-Tag muss als Text angegeben werden.');
  let identifier = value.trim().toLowerCase();
  if (!identifier) throw new Error('Ein Item oder Item-Tag darf nicht leer sein.');
  const isTag = identifier.startsWith('#');
  if (isTag) {
    if (!allowTag) throw new Error('Das Ergebnis muss eine Item-ID und darf kein Item-Tag sein.');
    identifier = identifier.slice(1);
  }
  if (!identifier.includes(':')) identifier = `minecraft:${identifier}`;
  const separator = identifier.indexOf(':');
  const namespace = identifier.slice(0, separator);
  const path = identifier.slice(separator + 1);
  if (identifier.indexOf(':', separator + 1) !== -1 || !namespacePattern.test(namespace) || !resourcePathPattern.test(path)) {
    throw new Error(`Ungültige Minecraft-ID: ${value}`);
  }
  if (path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`Ungültiger Pfad in der Minecraft-ID: ${value}`);
  }
  return `${isTag ? '#' : ''}${namespace}:${path}`;
}

function validateNamespace(namespaceValue) {
  if (typeof namespaceValue !== 'string') throw new Error('Der Namespace ist ungültig.');
  const namespace = namespaceValue.trim().toLowerCase();
  if (!namespace || !namespacePattern.test(namespace)) {
    throw new Error('Der Namespace darf nur Kleinbuchstaben, Zahlen, Punkt, Unterstrich und Bindestrich enthalten.');
  }
  return namespace;
}

function validateRecipeId(value) {
  if (typeof value !== 'string') throw new Error('Die Rezept-ID ist ungültig.');
  const id = value.trim().toLowerCase();
  if (!id || !recipeIdPattern.test(id) || id === '.' || id === '..') {
    throw new Error('Die Rezept-ID darf nur Kleinbuchstaben, Zahlen, Punkt, Unterstrich und Bindestrich enthalten.');
  }
  return id;
}

export function validatePackName(value) {
  if (typeof value !== 'string') throw new Error('Der Pack-Name ist ungültig.');
  const name = value.trim().toLowerCase();
  if (!name || !packNamePattern.test(name) || name === '.' || name === '..') {
    throw new Error('Der Pack-Name muss mit einem Kleinbuchstaben oder einer Zahl beginnen und darf nur Kleinbuchstaben, Zahlen, Punkt, Unterstrich und Bindestrich enthalten.');
  }
  return name;
}

function normalizeIngredient(value) {
  if (!String(value || '').trim()) return '';
  return normalizeResourceIdentifier(value, { allowTag: true });
}

function ingredientForVersion(identifier, plainIngredients) {
  if (plainIngredients) return identifier;
  if (identifier.startsWith('#')) return { tag: identifier.slice(1) };
  return { item: identifier };
}

function buildPattern(ingredients, schema) {
  if (!Array.isArray(ingredients) || ingredients.length !== 9) {
    throw new Error('Ein Crafting-Rezept benötigt genau neun Eingabefelder.');
  }
  const normalized = ingredients.map(normalizeIngredient);
  const used = [];
  normalized.forEach((ingredient, index) => { if (ingredient) used.push(index); });
  if (!used.length) throw new Error('Setze mindestens eine Zutat in das Crafting-Raster.');

  const minRow = Math.min(...used.map((index) => Math.floor(index / 3)));
  const maxRow = Math.max(...used.map((index) => Math.floor(index / 3)));
  const minColumn = Math.min(...used.map((index) => index % 3));
  const maxColumn = Math.max(...used.map((index) => index % 3));
  const symbols = new Map();
  const key = {};
  const pattern = [];

  for (let row = minRow; row <= maxRow; row += 1) {
    let line = '';
    for (let column = minColumn; column <= maxColumn; column += 1) {
      const ingredient = normalized[row * 3 + column];
      if (!ingredient) {
        line += ' ';
        continue;
      }
      let symbol = symbols.get(ingredient);
      if (!symbol) {
        symbol = alphabet[symbols.size];
        if (!symbol) throw new Error('Ein Rezept kann höchstens 26 verschiedene Zutaten verwenden.');
        symbols.set(ingredient, symbol);
        key[symbol] = ingredientForVersion(ingredient, schema.plainIngredients);
      }
      line += symbol;
    }
    pattern.push(line);
  }
  return { pattern, key };
}

function buildBeeComponents(recipe, outputId, schema) {
  if (outputId !== 'minecraft:beehive' && outputId !== 'minecraft:bee_nest') return undefined;
  const honeyLevel = Number(recipe.honeyLevel ?? 0);
  const beeCount = Number(recipe.beeCount ?? 0);
  if (!Number.isInteger(honeyLevel) || honeyLevel < 0 || honeyLevel > 5) {
    throw new Error('Der Honigstand muss zwischen 0 und 5 liegen.');
  }
  if (!Number.isInteger(beeCount) || beeCount < 0 || beeCount > 3) {
    throw new Error('Die Zahl der Bienen muss zwischen 0 und 3 liegen.');
  }
  if ((honeyLevel > 0 || beeCount > 0) && !schema.supportsItemComponents) {
    throw new Error('Honigstand und Bienen im Ergebnis benötigen Minecraft 1.20.5 oder neuer.');
  }
  if (beeCount > 0 && !schema.supportsBeeContents) {
    throw new Error('Bienen im Ergebnis benötigen Minecraft 1.21.2 oder neuer.');
  }
  const components = {};
  if (honeyLevel > 0) components['minecraft:block_state'] = { honey_level: String(honeyLevel) };
  if (beeCount > 0) {
    components['minecraft:bees'] = Array.from({ length: beeCount }, () => ({
      entity_data: { id: 'minecraft:bee' },
      ticks_in_hive: 0,
      min_ticks_in_hive: 600,
    }));
  }
  return Object.keys(components).length ? components : undefined;
}

export function buildRecipeDocument(recipe, version) {
  const schema = recipeSchemaForVersion(version);
  const id = validateRecipeId(recipe.id);
  const resultId = normalizeResourceIdentifier(recipe.resultId);
  const resultCount = Number(recipe.resultCount ?? 1);
  if (!Number.isInteger(resultCount) || resultCount < 1 || resultCount > 64) {
    throw new Error('Die Ergebnis-Anzahl muss zwischen 1 und 64 liegen.');
  }
  const type = recipe.type === 'shapeless' ? 'shapeless' : recipe.type === 'shaped' ? 'shaped' : null;
  if (!type) throw new Error('Wähle geformtes oder formloses Crafting aus.');

  const document = { type: `minecraft:crafting_${type}` };
  if (type === 'shaped') {
    Object.assign(document, buildPattern(recipe.ingredients, schema));
  } else {
    if (!Array.isArray(recipe.ingredients) || recipe.ingredients.length !== 9) {
      throw new Error('Ein Crafting-Rezept benötigt genau neun Eingabefelder.');
    }
    const ingredients = recipe.ingredients.map(normalizeIngredient).filter(Boolean);
    if (!ingredients.length) throw new Error('Setze mindestens eine Zutat in das Crafting-Raster.');
    document.ingredients = ingredients.map((ingredient) => ingredientForVersion(ingredient, schema.plainIngredients));
  }

  const result = { [schema.resultKey]: resultId, count: resultCount };
  const components = buildBeeComponents(recipe, resultId, schema);
  if (components) result.components = components;
  document.result = result;
  return { id, document };
}

function makePackFormat(formatValue, schema) {
  if (typeof formatValue !== 'string') throw new Error('Das Datapack-Format muss als Zahl angegeben werden.');
  const format = formatValue.trim();
  if (schema.modernPackMetadata) {
    const match = /^(\d+)(?:\.(\d+))?$/.exec(format);
    if (!match || Number(match[1]) < 82) {
      throw new Error('Für Minecraft 1.21.9 oder neuer muss ein Datapack-Format wie 121.0 angegeben werden.');
    }
    return [Number(match[1]), Number(match[2] || 0)];
  }
  if (!/^\d+$/.test(format) || Number(format) < 1) {
    throw new Error('Für diese Minecraft-Version muss ein ganzzahliges Datapack-Format angegeben werden.');
  }
  return Number(format);
}

export function buildDatapackFiles({ namespace: namespaceValue, description, format, version, recipes }) {
  const namespace = validateNamespace(namespaceValue);
  const schema = recipeSchemaForVersion(version);
  const cleanDescription = typeof description === 'string' ? description.trim() : '';
  if (!cleanDescription || cleanDescription.length > 256) {
    throw new Error('Die Datapack-Beschreibung muss zwischen 1 und 256 Zeichen lang sein.');
  }
  if (!Array.isArray(recipes) || recipes.length === 0 || recipes.length > 256) {
    throw new Error('Ein Datapack muss zwischen 1 und 256 Rezepten enthalten.');
  }

  const pack = { description: cleanDescription };
  const dataFormat = makePackFormat(format, schema);
  if (schema.modernPackMetadata) {
    pack.min_format = dataFormat;
    pack.max_format = dataFormat;
  } else {
    pack.pack_format = dataFormat;
  }

  const entries = [{
    path: 'pack.mcmeta',
    contents: `${JSON.stringify({ pack }, null, 2)}\n`,
  }];
  const ids = new Set();
  for (const recipe of recipes) {
    const built = buildRecipeDocument(recipe, version);
    if (ids.has(built.id)) throw new Error(`Die Rezept-ID „${built.id}“ ist doppelt vorhanden.`);
    ids.add(built.id);
    entries.push({
      path: `data/${namespace}/${schema.recipeDirectory}/${built.id}.json`,
      contents: `${JSON.stringify(built.document, null, 2)}\n`,
    });
  }
  return entries;
}

const crcTable = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  crcTable[index] = value >>> 0;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function write16(view, offset, value) { view.setUint16(offset, value, true); }
function write32(view, offset, value) { view.setUint32(offset, value >>> 0, true); }
function joinBytes(parts, totalLength) {
  const joined = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

export function createZip(entries) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 256) {
    throw new Error('Das ZIP-Archiv muss zwischen 1 und 256 Dateien enthalten.');
  }
  const encoder = new TextEncoder();
  const paths = new Set();
  const localParts = [];
  const centralParts = [];
  let localLength = 0;
  let centralLength = 0;

  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.contents !== 'string') {
      throw new Error('Das Datapack enthält einen ungültigen Dateieintrag.');
    }
    const path = entry.path;
    if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error(`Unsicherer ZIP-Dateipfad: ${path}`);
    }
    if (paths.has(path)) throw new Error(`Doppelte ZIP-Datei: ${path}`);
    paths.add(path);

    const name = encoder.encode(path);
    const data = encoder.encode(entry.contents);
    if (name.length > 0xffff || data.length > 0xffffffff) throw new Error(`Datapack-Datei ist zu groß: ${path}`);
    const checksum = crc32(data);
    const local = new Uint8Array(30 + name.length + data.length);
    const localView = new DataView(local.buffer);
    write32(localView, 0, 0x04034b50);
    write16(localView, 4, 20);
    write16(localView, 6, 0x0800);
    write16(localView, 8, 0);
    write16(localView, 10, 0);
    write16(localView, 12, 0x0021);
    write32(localView, 14, checksum);
    write32(localView, 18, data.length);
    write32(localView, 22, data.length);
    write16(localView, 26, name.length);
    write16(localView, 28, 0);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    localParts.push(local);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    write32(centralView, 0, 0x02014b50);
    write16(centralView, 4, 20);
    write16(centralView, 6, 20);
    write16(centralView, 8, 0x0800);
    write16(centralView, 10, 0);
    write16(centralView, 12, 0);
    write16(centralView, 14, 0x0021);
    write32(centralView, 16, checksum);
    write32(centralView, 20, data.length);
    write32(centralView, 24, data.length);
    write16(centralView, 28, name.length);
    write16(centralView, 30, 0);
    write16(centralView, 32, 0);
    write16(centralView, 34, 0);
    write16(centralView, 36, 0);
    write32(centralView, 38, 0);
    write32(centralView, 42, localLength);
    central.set(name, 46);
    centralParts.push(central);

    localLength += local.length;
    centralLength += central.length;
  }

  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  write32(endView, 0, 0x06054b50);
  write16(endView, 4, 0);
  write16(endView, 6, 0);
  write16(endView, 8, entries.length);
  write16(endView, 10, entries.length);
  write32(endView, 12, centralLength);
  write32(endView, 16, localLength);
  write16(endView, 20, 0);

  return joinBytes([...localParts, ...centralParts, end], localLength + centralLength + end.length);
}
