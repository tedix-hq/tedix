import { eq } from "drizzle-orm";
import type { CatalogApp, Category, NewCatalogApp } from "../../schema/catalog";
import type { NewAppCatalogChange } from "../../schema/catalog-sync";
import { catalogTables } from "./catalog-tables";
import { catalogNow } from "./clock";
import { recordCatalogChanges } from "./change-tracking";
import { isTemplatedMcpEndpoint } from "./endpoint-normalization";
import { isLookalikeCatalogName } from "./lookalike-names";
import type { SyncCatalogAppInput } from "./sync-input";
import type { DbClient as Database } from "../../client";
import {
	incomingLogoRepairFailed,
	isExternalCatalogLogoUrl,
	isTedixCatalogAssetUrl,
} from "./catalog-assets";
import {
	mergeCatalogRawData,
	mergeRichContent,
	toISODate,
} from "./catalog-content";

export async function updateCatalogAppFromStore(
	db: Database,
	existingApp: CatalogApp,
	input: SyncCatalogAppInput,
	{
		now,
		assetBaseUrl,
		isFeedSnapshot,
		mcpEndpointNormalized,
		mcpEndpointHash,
	}: {
		now: string;
		assetBaseUrl: string | undefined;
		isFeedSnapshot: boolean;
		mcpEndpointNormalized: string | null;
		mcpEndpointHash: string | null;
	},
): Promise<void> {
	const { appCatalog } = catalogTables(db);
	const isHostedAsset = (url: unknown) =>
		isTedixCatalogAssetUrl(url, assetBaseUrl);
	const isUsableLogo = (url: unknown) =>
		typeof url === "string" &&
		(url.startsWith("data:") ||
			url.startsWith("http://") ||
			url.startsWith("https://"));

	const shouldClearExistingLogo =
		incomingLogoRepairFailed(input.rawData) &&
		isExternalCatalogLogoUrl(existingApp.logoUrl, assetBaseUrl);

	const nextLogoUrl =
		input.logoUrl &&
		(!isUsableLogo(existingApp.logoUrl) ||
			existingApp.logoUrl == null ||
			(isHostedAsset(input.logoUrl) && !isHostedAsset(existingApp.logoUrl)))
			? input.logoUrl
			: shouldClearExistingLogo
				? null
				: existingApp.logoUrl;

	const nextLogoUrlDark =
		input.logoUrlDark &&
		(!isUsableLogo(existingApp.logoUrlDark) ||
			existingApp.logoUrlDark == null ||
			(isHostedAsset(input.logoUrlDark) &&
				!isHostedAsset(existingApp.logoUrlDark)))
			? input.logoUrlDark
			: existingApp.logoUrlDark;

	const nextScreenshots =
		input.screenshots && input.screenshots.length > 0
			? existingApp.screenshots &&
				existingApp.screenshots.length > 0 &&
				!(
					input.screenshots.some(isHostedAsset) &&
					!existingApp.screenshots.some(isHostedAsset)
				)
				? existingApp.screenshots
				: input.screenshots
			: existingApp.screenshots;

	const nextSeoDescription =
		input.seoDescription && !existingApp.seoDescription
			? input.seoDescription
			: existingApp.seoDescription;

	const nextCategories =
		input.categories && input.categories.length > 0
			? existingApp.categories && existingApp.categories.length > 0
				? existingApp.categories
				: input.categories
			: existingApp.categories;

	const incomingCategory =
		input.category ?? (input.categories?.[0] as Category | undefined) ?? null;
	const existingCategory =
		existingApp.category ??
		(existingApp.categories?.[0] as Category | undefined) ??
		null;

	// Change detection: track field-level diffs before updating
	const changesToRecord: NewAppCatalogChange[] = [];
	const trackedFields = [
		{ field: "name", old: existingApp.name, new: input.name },
		{
			field: "description",
			old: existingApp.description,
			new: input.description,
		},
		{ field: "status", old: existingApp.status, new: input.status },
		{ field: "category", old: existingApp.category, new: input.category },
		{ field: "developer", old: existingApp.developer, new: input.developer },
		{ field: "version", old: existingApp.version, new: input.version },
		{
			field: "versionNotes",
			old: existingApp.versionNotes,
			new: input.versionNotes,
		},
		{ field: "logoUrl", old: existingApp.logoUrl, new: input.logoUrl },
	];

	for (const { field, old: oldVal, new: newVal } of trackedFields) {
		if (newVal != null && oldVal !== newVal) {
			const isVersionBump = field === "version";
			changesToRecord.push({
				id: crypto.randomUUID(),
				catalogAppId: existingApp.id,
				changeType: isVersionBump ? "version_bump" : "updated",
				fieldName: field,
				oldValue: oldVal ?? null,
				newValue: newVal,
				versionBefore: isVersionBump ? (oldVal ?? null) : null,
				versionAfter: isVersionBump ? newVal : null,
				detectedAt: new Date().toISOString(),
			});
		}
	}

	if (changesToRecord.length > 0) {
		await recordCatalogChanges(db, changesToRecord);
	}

	const normalizedExisting = toISODate(existingApp.sourceCreatedAt);
	const normalizedInput = toISODate(input.sourceCreatedAt);
	const mergedSourceCreatedAt =
		normalizedExisting && normalizedInput
			? normalizedExisting <= normalizedInput
				? normalizedExisting
				: normalizedInput
			: (normalizedExisting ?? normalizedInput);

	// A public marketplace refresh carries no new Tedix connector health check.
	const keepHealthVisibility =
		isFeedSnapshot &&
		input.status === "ENABLED" &&
		input.reviewStatus === "RELEASED" &&
		existingApp.reviewStatus === "RELEASED" &&
		(existingApp.status === "ENABLED" || existingApp.status === "DISABLED") &&
		existingApp.isDiscoverable === false &&
		(existingApp.healthStatus === "blocked" ||
			existingApp.healthStatus === "unhealthy");

	// Update existing app with merged data
	// Also update endpoint fields if input provides a better/changed URL
	await db
		.update(appCatalog)
		.set({
			// Update basic info (prefer newer data), but never trade a clean
			// name for a lookalike spelling of it ("Composio" → "Cоmpоsiо").
			name:
				isLookalikeCatalogName(input.name) &&
				!isLookalikeCatalogName(existingApp.name)
					? existingApp.name
					: input.name,
			description: input.description ?? existingApp.description,
			modelDescription: input.modelDescription ?? existingApp.modelDescription,
			// Keep connectorType from first source
			distributionChannel:
				input.distributionChannel ?? existingApp.distributionChannel,
			developerType: input.developerType ?? existingApp.developerType,
			status: (input.status ??
				(existingApp.status === "DISABLED"
					? "ENABLED"
					: existingApp.status)) as NewCatalogApp["status"],
			category: incomingCategory ?? existingCategory,
			developer: input.developer ?? existingApp.developer,
			website: input.website ?? existingApp.website,
			privacyPolicy: input.privacyPolicy ?? existingApp.privacyPolicy,
			termsOfService: input.termsOfService ?? existingApp.termsOfService,
			logoUrl: nextLogoUrl,
			logoUrlDark: nextLogoUrlDark,
			service: input.service ?? existingApp.service,
			version: input.version ?? existingApp.version,
			versionId: input.versionId ?? existingApp.versionId,
			versionNotes: input.versionNotes ?? existingApp.versionNotes,
			seoDescription: nextSeoDescription,
			screenshots: nextScreenshots,
			categories: nextCategories,
			subCategories: input.subCategories ?? existingApp.subCategories,
			reviewStatus: input.reviewStatus ?? existingApp.reviewStatus,
			supportsFullActions:
				input.supportsFullActions || existingApp.supportsFullActions,
			safetyStatus: input.safetyStatus ?? existingApp.safetyStatus,
			sourceCreatedAt: mergedSourceCreatedAt,
			// Update endpoint fields (prefer input if provided, keep existing otherwise)
			// This ensures endpoint data stays current as stores update their URLs.
			// A `{url}` template never replaces a concrete endpoint: a template
			// listing merged onto its runnable vendor row matches that row by
			// listing, and must not break it on every import.
			baseUrl:
				isTemplatedMcpEndpoint(input.baseUrl) && existingApp.mcpEndpointHash
					? existingApp.baseUrl
					: (input.baseUrl ?? existingApp.baseUrl),
			mcpEndpointNormalized:
				mcpEndpointNormalized ?? existingApp.mcpEndpointNormalized,
			mcpEndpointHash: mcpEndpointHash ?? existingApp.mcpEndpointHash,
			// Documentation & support (fill if missing)
			documentationUrl: input.documentationUrl ?? existingApp.documentationUrl,
			supportUrl: input.supportUrl ?? existingApp.supportUrl,
			// Merge capabilities (OR logic - if any store says true, it's true)
			hasWrites: input.hasWrites || existingApp.hasWrites,
			hasInteractive: input.hasInteractive || existingApp.hasInteractive,
			hasFileSearch: input.hasFileSearch || existingApp.hasFileSearch,
			hasDeepResearch: input.hasDeepResearch || existingApp.hasDeepResearch,
			hasSync: input.hasSync || existingApp.hasSync,
			// Discovery fields
			isDiscoverable: input.isDiscoverable ?? existingApp.isDiscoverable,
			keywordsForDiscovery:
				input.keywordsForDiscovery ?? existingApp.keywordsForDiscovery,
			keywordsForTriggering:
				input.keywordsForTriggering ?? existingApp.keywordsForTriggering,
			// System hints (JSON blob)
			systemHints: {
				...existingApp.systemHints,
				...input.systemHints,
				tierLevel:
					input.systemHints?.tierLevel ?? existingApp.systemHints?.tierLevel,
				isDangerous:
					input.systemHints?.isDangerous ??
					existingApp.systemHints?.isDangerous,
				badgeText:
					input.systemHints?.badgeText ?? existingApp.systemHints?.badgeText,
				estimatedDurationSeconds:
					input.systemHints?.estimatedDurationSeconds ??
					existingApp.systemHints?.estimatedDurationSeconds,
				isFeatured:
					input.systemHints?.isFeatured || existingApp.systemHints?.isFeatured,
				svgLogo: input.systemHints?.svgLogo ?? existingApp.systemHints?.svgLogo,
				keywordInvocations:
					input.systemHints?.keywordInvocations ??
					existingApp.systemHints?.keywordInvocations,
				actionLabel:
					input.systemHints?.actionLabel ??
					existingApp.systemHints?.actionLabel,
				shortLabel:
					input.systemHints?.shortLabel ?? existingApp.systemHints?.shortLabel,
				suggestedPromptTheme:
					input.systemHints?.suggestedPromptTheme ??
					existingApp.systemHints?.suggestedPromptTheme,
				allowInTemporaryChat:
					input.systemHints?.allowInTemporaryChat ??
					existingApp.systemHints?.allowInTemporaryChat,
				persistBetweenMessages:
					input.systemHints?.persistBetweenMessages ??
					existingApp.systemHints?.persistBetweenMessages,
			},
			// Scores: registry quality fields (JSON blob, merge with existing)
			scores: {
				...existingApp.scores,
				...input.scores,
				implementsRetrievable:
					input.scores?.implementsRetrievable ||
					existingApp.scores?.implementsRetrievable,
				retrievableReason:
					input.scores?.retrievableReason ??
					existingApp.scores?.retrievableReason,
			},
			// Auth types: update if incoming is more specific (non-null replaces null)
			authTypes: input.authTypes ?? existingApp.authTypes,
			mcpMetadata: input.mcpMetadata,
			// Rich content JSON (merge: incoming fills gaps, existing preserved)
			richContent: mergeRichContent(
				existingApp.richContent,
				input.richContent,
				assetBaseUrl,
			),
			rawData: mergeCatalogRawData(existingApp.rawData, input.rawData),
			lastSyncedAt: now,
			...(keepHealthVisibility
				? { status: existingApp.status, isDiscoverable: false }
				: {}),
			// Re-enable delisted apps that reappear in a sync
			...(existingApp.status === "DELISTED"
				? { status: "ENABLED" as const, isDiscoverable: true }
				: {}),
			// First-seen tracking (JSON blob)
			firstSeen: {
				at: existingApp.firstSeen?.at ?? now,
				releasedAt:
					existingApp.firstSeen?.releasedAt ??
					(input.reviewStatus === "RELEASED" ? now : null),
				inDirectoryAt:
					existingApp.firstSeen?.inDirectoryAt ??
					(input.seenInDirectory ? now : null),
			},
			updatedAt: catalogNow(db),
		})
		.where(eq(appCatalog.id, existingApp.id));
}
