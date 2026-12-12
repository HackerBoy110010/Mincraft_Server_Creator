export type RecipeDraft = {
  id: string;
  type: 'shaped' | 'shapeless';
  ingredients: string[];
  resultId: string;
  resultCount: number;
  honeyLevel?: number;
  beeCount?: number;
};

export type DatapackFile = { path: string; contents: string };

export function recipeSchemaForVersion(version: string): {
  recipeDirectory: 'recipe' | 'recipes';
  resultKey: 'id' | 'item';
  plainIngredients: boolean;
  supportsItemComponents: boolean;
  supportsBeeContents: boolean;
  modernPackMetadata: boolean;
};
export function defaultPackFormat(version: string): string;
export function normalizeResourceIdentifier(value: string, options?: { allowTag?: boolean }): string;
export function validatePackName(value: string): string;
export function buildRecipeDocument(recipe: RecipeDraft, version: string): { id: string; document: Record<string, unknown> };
export function buildDatapackFiles(options: {
  namespace: string;
  description: string;
  format: string;
  version: string;
  recipes: RecipeDraft[];
}): DatapackFile[];
export function createZip(entries: DatapackFile[]): Uint8Array;
