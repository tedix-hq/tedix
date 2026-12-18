import {
	getCatalogCategoryAliases,
	normalizeCatalogCategory,
} from "@tedix/api-contract/utils/catalog-categories";
import type { Category } from "../../schema/catalog";

export function canonicalCatalogCategory(
	category: string | null | undefined,
): Category | null {
	return normalizeCatalogCategory(category) as Category | null;
}

export function catalogCategoryFilterValues(category: string): Category[] {
	return getCatalogCategoryAliases(category) as Category[];
}
