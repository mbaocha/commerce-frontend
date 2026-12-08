import globalConfigJson from './global.v3.json';

type GlobalConfig = typeof globalConfigJson;
type BusinessCategories = GlobalConfig['business_categories'];
type BusinessCategoryEntry = Exclude<BusinessCategories[keyof BusinessCategories], string>;

// Allow selecting a different global config file via environment variable.
// Supported values (case-insensitive): "global.v3.json", "v3", "default".
const GLOBAL_CONFIG_VARIANTS: Record<string, GlobalConfig> & { default: GlobalConfig } = {
  'default': globalConfigJson,
  'global.v3.json': globalConfigJson,
  'v3': globalConfigJson,
};

let cachedConfig: Readonly<GlobalConfig> | null = null;

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      const child = (value as Record<string, unknown>)[key];
      if (child && typeof child === 'object' && !Object.isFrozen(child)) {
        deepFreeze(child);
      }
    }
  }
  return value as Readonly<T>;
}

function selectConfig(): GlobalConfig {
  const envValue = process.env.NEXT_PUBLIC_GLOBAL_CONFIG_FILE || process.env.GLOBAL_CONFIG_FILE;
  if (!envValue) {
    return GLOBAL_CONFIG_VARIANTS.default;
  }

  const key = envValue.trim().toLowerCase();
  if (GLOBAL_CONFIG_VARIANTS[key]) {
    return GLOBAL_CONFIG_VARIANTS[key];
  }

  console.warn(`[globalConfig] Unknown config "${envValue}", falling back to default global.v3.json`);
  return GLOBAL_CONFIG_VARIANTS.default;
}

function loadGlobalConfig(): Readonly<GlobalConfig> {
  if (!cachedConfig) {
    const source = selectConfig();
    const clone = JSON.parse(JSON.stringify(source)) as GlobalConfig;
    cachedConfig = deepFreeze(clone);
  }
  return cachedConfig;
}

export const getGlobalConfig = (): Readonly<GlobalConfig> => loadGlobalConfig();

/**
 * Ensures the global configuration is loaded once per process.
 * Safe to call multiple times; subsequent calls return the cached instance.
 */
export const ensureGlobalConfigLoaded = (): Readonly<GlobalConfig> =>
  loadGlobalConfig();

function getBusinessCategory(categoryId: string): BusinessCategoryEntry | undefined {
  const categories: Record<string, BusinessCategoryEntry | string>
    = loadGlobalConfig().business_categories;
  const category = categories[categoryId];
  return typeof category === 'object' ? category : undefined;
}

export type BusinessCategorySummary = {
  id: string;
  display_name: string;
  business_type: string;
};

export function listBusinessCategories(): BusinessCategorySummary[] {
  const config = loadGlobalConfig();
  const { _comment, ...categories } = config.business_categories;
  return Object.entries(categories).map(([id, category]) => ({
    id,
    display_name: category.display_name,
    business_type: category.business_type,
  }));
}

export function getBusinessTypeForCategory(
  categoryId: string | null | undefined,
): string | null {
  if (!categoryId) {
    return null;
  }
  const category = getBusinessCategory(categoryId);
  return category?.business_type ?? null;
}

export function getBusinessCategoryDisplayName(
  categoryId: string | null | undefined,
): string | null {
  if (!categoryId) {
    return null;
  }
  const category = getBusinessCategory(categoryId);
  return category?.display_name ?? null;
}

export function findBusinessCategoryIdByDisplayName(
  displayName: string | null | undefined,
): string | null {
  if (!displayName) {
    return null;
  }
  const normalized = displayName.trim().toLowerCase();
  const { _comment, ...categories } = loadGlobalConfig().business_categories;
  for (const [id, category] of Object.entries(categories)) {
    if (category.display_name.toLowerCase() === normalized) {
      return id;
    }
  }
  return null;
}

export function isTemplateFreeServiceCategory(categoryId: string | null | undefined): boolean {
  const category = categoryId ? getBusinessCategory(categoryId) : undefined;
  return category?.business_type === 'services'
    && !!category.families
    && Object.keys(category.families).length === 0;
}

export type BusinessFamilySummary = {
  id: string;
  display_name: string;
};

export function listFamiliesForBusinessCategory(
  categoryId: string | null | undefined,
): BusinessFamilySummary[] {
  if (!categoryId) {
    return [];
  }
  const category = getBusinessCategory(categoryId);
  if (!category?.families) {
    return [];
  }
  return Object.entries(category.families).map(([id, family]) => ({
    id,
    display_name: family.display_name,
  }));
}
