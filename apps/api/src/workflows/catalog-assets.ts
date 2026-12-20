import type { SyncCatalogAppInput } from "@tedix/db/queries/catalog/sync-input";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	copyCatalogAssetToR2,
	copyFallbackFaviconToR2,
	listStoredCatalogAssets,
	safeAssetSegment,
} from "./catalog-assets-r2";

export async function normalizeCatalogAssets(
	env: CloudflareEnv,
	inputs: SyncCatalogAppInput[],
): Promise<SyncCatalogAppInput[]> {
	return Promise.all(
		inputs.map((input) => normalizeCatalogAssetsForInput(env, input)),
	);
}

export async function normalizeCatalogAssetsForInput(
	env: CloudflareEnv,
	input: SyncCatalogAppInput,
): Promise<SyncCatalogAppInput> {
	const source = safeAssetSegment(input.source);
	const sourceAppId = safeAssetSegment(input.sourceAppId);
	const keyRoot = `app_catalog/${source}/${sourceAppId}`;
	const stored = await listStoredCatalogAssets(env, keyRoot);
	const next: SyncCatalogAppInput = {
		...input,
		logoUrl: null,
		logoUrlDark: null,
		richContent: input.richContent ? { ...input.richContent } : null,
		screenshots: input.screenshots ? [...input.screenshots] : null,
	};

	if (input.logoUrl) {
		const logo = await copyCatalogAssetToR2(
			env,
			input.logoUrl,
			`${keyRoot}/logo`,
			stored,
			`${keyRoot}/logo.unavailable`,
		);
		if (logo.url) {
			next.logoUrl = logo.url;
			next.rawData = withCatalogAssetQuality(next.rawData, {
				logoStatus: logo.status,
				logoSourceUrl: input.logoUrl,
			});
		} else {
			const fallbackLogo = await copyFallbackFaviconToR2(
				env,
				input,
				`${keyRoot}/logo`,
				stored,
			);
			if (fallbackLogo.url) {
				next.logoUrl = fallbackLogo.url;
			}
			next.rawData = withCatalogAssetQuality(next.rawData, {
				logoStatus: fallbackLogo.url ? "fallback_favicon" : logo.status,
				logoSourceUrl: input.logoUrl,
			});
		}
	} else {
		const fallbackLogo = await copyFallbackFaviconToR2(
			env,
			input,
			`${keyRoot}/logo`,
			stored,
		);
		if (fallbackLogo.url) {
			next.logoUrl = fallbackLogo.url;
		}
		next.rawData = withCatalogAssetQuality(next.rawData, {
			logoStatus: fallbackLogo.url ? "fallback_favicon" : "missing",
			logoSourceUrl: null,
		});
	}

	if (input.logoUrlDark) {
		const logoDark = await copyCatalogAssetToR2(
			env,
			input.logoUrlDark,
			`${keyRoot}/logo-dark`,
			stored,
			`${keyRoot}/logo-dark.unavailable`,
		);
		if (logoDark.url) next.logoUrlDark = logoDark.url;
	}

	const screenshotUrls = input.screenshots?.slice(0, 4) ?? [];
	if (screenshotUrls.length > 0) {
		const screenshotAssets = await Promise.all(
			screenshotUrls.map((screenshot, index) =>
				copyCatalogAssetToR2(
					env,
					screenshot,
					`${keyRoot}/screenshots/${index + 1}`,
					stored,
				),
			),
		);
		const r2Screenshots = screenshotAssets.flatMap((asset) =>
			asset.url ? [asset.url] : [],
		);
		if (r2Screenshots.length > 0) {
			next.screenshots = r2Screenshots;
			next.richContent = {
				...next.richContent,
				screenshotUrl: r2Screenshots[0] ?? null,
			};
		}
		next.rawData = withCatalogAssetQuality(next.rawData, {
			screenshotStatus:
				r2Screenshots.length === screenshotUrls.length
					? "normalized"
					: r2Screenshots.length > 0
						? "partial"
						: "missing",
			screenshotCount: r2Screenshots.length,
		});
	}

	return next;
}

function withCatalogAssetQuality(
	rawData: Record<string, unknown> | null | undefined,
	assetQuality: Record<string, unknown>,
): ReturnType<typeof toJsonRecord> {
	const base = typeof rawData === "object" && rawData !== null ? rawData : {};
	const currentQuality =
		typeof base.quality === "object" && base.quality !== null
			? (base.quality as Record<string, unknown>)
			: {};
	return toJsonRecord({
		...base,
		quality: {
			...currentQuality,
			...assetQuality,
			lastAssetCheckedAt: new Date().toISOString(),
		},
	});
}
