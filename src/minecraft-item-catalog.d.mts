export type MinecraftPickerLanguage = 'de' | 'en';

export interface MinecraftPickerItem {
  id: string;
  name: string;
  nameEn: string;
  type: 'block' | 'item';
  introducedIn: string;
  sprite: number;
}

export interface MinecraftPickerTag {
  id: string;
  name: string;
  nameEn: string;
  introducedIn: string;
  sampleItem: string | null;
  sprite: number | null;
}

export interface MinecraftPickerCatalog {
  sourceVersion: string;
  source: Record<string, string>;
  availabilitySnapshots: string[];
  counts: { items: number; blockItems: number; itemsOnly: number; blocksWithoutItem: number; tags: number };
  atlas: { columns: number; rows: number; cellSize: number; spriteCount: number; file: string };
  items: MinecraftPickerItem[];
  tags: MinecraftPickerTag[];
}

export const MINECRAFT_PICKER_CATALOG: MinecraftPickerCatalog;
export const MINECRAFT_ITEM_BY_ID: Map<string, MinecraftPickerItem>;
export const MINECRAFT_TAG_BY_ID: Map<string, MinecraftPickerTag>;
export function parseMinecraftVersion(value: unknown): [number, number, number] | null;
export function compareMinecraftVersions(left: string, right: string): number | null;
export function findMinecraftCatalogEntry(identifier: string): MinecraftPickerItem | MinecraftPickerTag | null;
export function getMinecraftCatalogEntryName(entry: MinecraftPickerItem | MinecraftPickerTag | null, language?: MinecraftPickerLanguage): string;
export function isMinecraftCatalogEntryAvailable(entry: MinecraftPickerItem | MinecraftPickerTag | null, targetVersion: string): boolean;
export function validateMinecraftCatalogRecipes(recipes: Array<{ id?: string; ingredients: string[]; resultId?: string }>, targetVersion: string): void;
