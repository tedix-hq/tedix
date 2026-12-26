import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { RichContent } from "../../schema/catalog";
import { toJsonRecord } from "../../utils/json";
import { isTedixCatalogAssetUrl } from "./catalog-assets";

/** Normalize any date string to ISO 8601 format for consistent SQLite sorting. */
export function toISODate(d: string | null | undefined): string | null {
	if (!d) return null;
	try {
		const parsed = new Date(d);
		if (Number.isNaN(parsed.getTime())) return null;
		return parsed.toISOString();
	} catch {
		return null;
	}
}

/** Normalize date fields inside rich content. */
export function normalizeRichContent(
	rc: RichContent | null | undefined,
): RichContent | null {
	if (!rc) return null;
	return {
		...rc,
		publishedAt: toISODate(rc.publishedAt),
		sourceUpdatedAt: toISODate(rc.sourceUpdatedAt),
		enrichedAt: toISODate(rc.enrichedAt),
		enrichmentFailedAt: toISODate(rc.enrichmentFailedAt),
	};
}

/** Merge rich content: incoming fills gaps in existing. */
export function mergeRichContent(
	existing: RichContent | null | undefined,
	incoming: RichContent | null | undefined,
	assetBaseUrl?: string,
): RichContent | null {
	if (!incoming && !existing) return null;
	if (!incoming) return existing ?? null;
	if (!existing) return normalizeRichContent(incoming);
	return {
		htmlDescription: incoming.htmlDescription ?? existing.htmlDescription,
		heroVideoId: incoming.heroVideoId ?? existing.heroVideoId,
		heroVideoPreviewLink:
			incoming.heroVideoPreviewLink ?? existing.heroVideoPreviewLink,
		installCommand: incoming.installCommand ?? existing.installCommand,
		serverLabel: incoming.serverLabel ?? existing.serverLabel,
		publishedAt: toISODate(incoming.publishedAt) ?? existing.publishedAt,
		sourceUpdatedAt:
			toISODate(incoming.sourceUpdatedAt) ?? existing.sourceUpdatedAt,
		enrichmentError:
			incoming.enrichmentError !== undefined
				? incoming.enrichmentError
				: existing.enrichmentError,
		screenshotUrl:
			isTedixCatalogAssetUrl(incoming.screenshotUrl, assetBaseUrl) &&
			!isTedixCatalogAssetUrl(existing.screenshotUrl, assetBaseUrl)
				? incoming.screenshotUrl
				: (existing.screenshotUrl ?? incoming.screenshotUrl),
		enrichedDescription:
			incoming.enrichedDescription ?? existing.enrichedDescription,
		socialLinks: incoming.socialLinks ?? existing.socialLinks,
		enrichedAt: toISODate(incoming.enrichedAt) ?? existing.enrichedAt,
		enrichmentSource: incoming.enrichmentSource ?? existing.enrichmentSource,
		enrichmentFailedAt:
			incoming.enrichmentFailedAt !== undefined
				? toISODate(incoming.enrichmentFailedAt)
				: existing.enrichmentFailedAt,
		enrichmentSkipped: incoming.enrichmentSkipped ?? existing.enrichmentSkipped,
		enrichmentExempt: incoming.enrichmentExempt ?? existing.enrichmentExempt,
		examplePrompts: incoming.examplePrompts ?? existing.examplePrompts,
		// Operator text always wins over a feed.
		operatorDescription: existing.operatorDescription,
		unavailableReason: existing.unavailableReason,
	};
}

/** The operator's description when there is one, else the feed's. */
export function catalogAppDescription(app: {
	description?: string | null;
	richContent?: Pick<RichContent, "operatorDescription"> | null;
}): string | null {
	return app.richContent?.operatorDescription ?? app.description ?? null;
}

export function mergeCatalogRawData(
	existing: Record<string, unknown> | null | undefined,
	incoming: Record<string, unknown> | null | undefined,
): Record<string, JsonValue> | null {
	if (!existing && !incoming) return null;
	const next = isRecord(existing) ? { ...existing } : {};
	if (!isRecord(incoming))
		return Object.keys(next).length > 0 ? toJsonRecord(next) : null;

	for (const [key, value] of Object.entries(incoming)) {
		if (value === undefined || value === null) continue;
		if (key === "quality" && isRecord(value)) {
			const existingQuality = isRecord(next.quality) ? next.quality : {};
			next.quality = { ...existingQuality, ...value };
			continue;
		}
		next[key] = value;
	}

	return Object.keys(next).length > 0 ? toJsonRecord(next) : null;
}
