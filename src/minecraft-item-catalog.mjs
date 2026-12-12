import catalog from './minecraft-picker-catalog.json' with { type: 'json' };
import { normalizeResourceIdentifier } from './datapack-builder.mjs';

export const MINECRAFT_PICKER_CATALOG = catalog;
export const MINECRAFT_ITEM_BY_ID = new Map(catalog.items.map((item) => [item.id, item]));
export const MINECRAFT_TAG_BY_ID = new Map(catalog.tags.map((tag) => [tag.id, tag]));

export function parseMinecraftVersion(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

export function compareMinecraftVersions(left, right) {
  const a = parseMinecraftVersion(left);
  const b = parseMinecraftVersion(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

export function findMinecraftCatalogEntry(identifier) {
  if (typeof identifier !== 'string') return null;
  const normalized = identifier.trim().toLowerCase();
  return MINECRAFT_ITEM_BY_ID.get(normalized) || MINECRAFT_TAG_BY_ID.get(normalized) || null;
}

export function getMinecraftCatalogEntryName(entry, language = 'de') {
  if (!entry) return '';
  return language === 'en' ? entry.nameEn : entry.name;
}

export function isMinecraftCatalogEntryAvailable(entry, targetVersion) {
  if (!entry) return false;
  const catalogComparison = compareMinecraftVersions(targetVersion, MINECRAFT_PICKER_CATALOG.sourceVersion);
  if (catalogComparison === null || catalogComparison > 0) return false;
  const comparison = compareMinecraftVersions(targetVersion, entry.introducedIn);
  return comparison !== null && comparison >= 0;
}

function validateVanillaIdentifier(value, targetVersion, { allowTag = false, recipeLabel = '' } = {}) {
  const identifier = normalizeResourceIdentifier(value, { allowTag });
  if (!identifier.startsWith('minecraft:') && !identifier.startsWith('#minecraft:')) return identifier;

  const sourceComparison = compareMinecraftVersions(targetVersion, MINECRAFT_PICKER_CATALOG.sourceVersion);
  const label = recipeLabel ? `${recipeLabel}: ` : '';
  if (sourceComparison === null) {
    throw new Error(`${label}Minecraft-Zielversion „${targetVersion}“ kann nicht mit dem Vanilla-Katalog abgeglichen werden.`);
  }
  if (sourceComparison > 0) {
    throw new Error(`${label}Der Vanilla-Item-Katalog reicht bis Minecraft ${MINECRAFT_PICKER_CATALOG.sourceVersion}; für die neuere Zielversion ${targetVersion} fehlen möglicherweise Einträge.`);
  }

  const entry = findMinecraftCatalogEntry(identifier);
  if (!entry) {
    throw new Error(`${label}${identifier} ist kein bekanntes Vanilla-Item oder Item-Tag aus Minecraft ${MINECRAFT_PICKER_CATALOG.sourceVersion}. Für Mod-Items muss ein eigener Namespace verwendet werden.`);
  }
  if (!isMinecraftCatalogEntryAvailable(entry, targetVersion)) {
    throw new Error(`${label}${identifier} gibt es erst ab Minecraft ${entry.introducedIn}; Zielversion ist ${targetVersion}.`);
  }
  return identifier;
}

export function validateMinecraftCatalogRecipes(recipes, targetVersion) {
  for (const [recipeIndex, recipe] of recipes.entries()) {
    const recipeLabel = `Rezept ${recipe.id || recipeIndex + 1}`;
    if (!Array.isArray(recipe.ingredients)) continue;
    for (const [ingredientIndex, ingredient] of recipe.ingredients.entries()) {
      if (!String(ingredient || '').trim()) continue;
      validateVanillaIdentifier(ingredient, targetVersion, {
        allowTag: true,
        recipeLabel: `${recipeLabel}, Feld ${ingredientIndex + 1}`,
      });
    }
    if (String(recipe.resultId || '').trim()) {
      validateVanillaIdentifier(recipe.resultId, targetVersion, {
        recipeLabel: `${recipeLabel}, Ergebnis`,
      });
    }
  }
}
