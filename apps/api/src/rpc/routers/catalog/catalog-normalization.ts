import { canonicalCatalogCategory } from "@tedix/db/queries/catalog/category-filters";

export function getDaysSince(
	dateString: string | null | undefined,
): number | null {
	if (!dateString) return null;
	const date = new Date(dateString);
	if (Number.isNaN(date.getTime())) return null;
	return Math.max(0, Math.floor((Date.now() - date.getTime()) / 86400000));
}

export function hasUsableLogo(
	logoUrl: string | null | undefined,
	svgLogo: string | null | undefined,
): boolean {
	if (svgLogo) return true;
	if (!logoUrl) return false;
	return !logoUrl.startsWith("connectors://");
}

export function sanitizePublicText(
	value: string | null | undefined,
): string | null {
	if (typeof value !== "string") return null;
	const normalized = value
		.replace(/\\r\\n/g, "\n")
		.replace(/\\n/g, "\n")
		.replace(/\\r/g, "\n")
		.replace(/\\t/g, " ")
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return normalized.length > 0 ? normalized : null;
}

export function publicLogoUrl(
	logoUrl: string | null | undefined,
): string | null {
	if (!logoUrl) return null;
	const trimmed = logoUrl.trim();
	if (!/^https?:\/\//i.test(trimmed)) return null;
	if (/^data:image\//i.test(trimmed)) return null;
	if (trimmed.startsWith("connectors://")) return null;
	return trimmed;
}

export function publicCategory(
	category: string | null | undefined,
): string | null {
	return canonicalCatalogCategory(category) ?? category ?? null;
}

export function publicCategories(
	categories: string[] | null | undefined,
): string[] | null {
	const normalized =
		categories
			?.map(publicCategory)
			.filter((category): category is string => Boolean(category)) ?? [];
	return normalized.length > 0 ? Array.from(new Set(normalized)) : null;
}

export function syncLogSourceLabel(
	source: string | null | undefined,
	details: unknown,
): string | null {
	if (source) return source;
	if (!details || typeof details !== "object" || Array.isArray(details)) {
		return null;
	}
	const detailRecord = details as Record<string, unknown>;
	const detailSource = detailRecord.source;
	return typeof detailSource === "string" && detailSource.trim()
		? detailSource.trim()
		: null;
}
