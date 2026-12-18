import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { isTedixCatalogAssetUrl } from "@tedix/db/queries/catalog/tool-source-policy";
import type { SyncCatalogAppInput } from "@tedix/db/queries/catalog/upsert-sync";
import { toJsonRecord } from "@tedix/db/utils/json";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { assetsBaseUrl as resolveAssetsBaseUrl } from "./assets-base-url";

const CATALOG_ASSET_FETCH_TIMEOUT_MS = 10_000;
const MAX_CATALOG_ASSET_BYTES = 8_000_000;

type StoredCatalogAssets = {
	copies: Map<string, { key: string; sourceUrl: string }>;
	unavailable: Map<string, string>;
};

type NormalizedCatalogAsset = {
	url: string | null;
	normalized: boolean;
	status:
		| "normalized"
		| "already_normalized"
		| "missing"
		| "fetch_failed"
		| "invalid";
};

function assetsBaseUrl(env: CloudflareEnv): string {
	return resolveAssetsBaseUrl(env);
}

function safeAssetSegment(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 140) || crypto.randomUUID()
	);
}

function extensionFromContentType(
	contentType: string,
	url: string,
): { ext: string; contentType: string } {
	const lowerType = contentType.toLowerCase();
	const lowerUrl = url.toLowerCase().split("?")[0] ?? "";
	if (lowerType.includes("svg") || lowerUrl.endsWith(".svg")) {
		return { ext: "svg", contentType: "image/svg+xml" };
	}
	if (lowerType.includes("webp") || lowerUrl.endsWith(".webp")) {
		return { ext: "webp", contentType: "image/webp" };
	}
	if (lowerType.includes("png") || lowerUrl.endsWith(".png")) {
		return { ext: "png", contentType: "image/png" };
	}
	if (
		lowerType.includes("jpeg") ||
		lowerType.includes("jpg") ||
		lowerUrl.endsWith(".jpg") ||
		lowerUrl.endsWith(".jpeg")
	) {
		return { ext: "jpg", contentType: "image/jpeg" };
	}
	if (lowerType.includes("gif") || lowerUrl.endsWith(".gif")) {
		return { ext: "gif", contentType: "image/gif" };
	}
	return { ext: "png", contentType: "image/png" };
}

/**
 * One list call per listing recovers its copied images and unavailable logos.
 */
async function listStoredCatalogAssets(
	env: CloudflareEnv,
	keyRoot: string,
): Promise<StoredCatalogAssets> {
	const stored: StoredCatalogAssets = {
		copies: new Map(),
		unavailable: new Map(),
	};
	try {
		const listed = await env.R2_BUCKET.list({
			prefix: `${keyRoot}/`,
			include: ["customMetadata"],
		});
		for (const object of listed.objects) {
			const unavailableSourceHash =
				object.customMetadata?.unavailableSourceHash;
			if (unavailableSourceHash) {
				stored.unavailable.set(object.key, unavailableSourceHash);
				continue;
			}
			const sourceUrl = object.customMetadata?.sourceUrl;
			if (!sourceUrl) continue;
			stored.copies.set(object.key.replace(/\.[^./]+$/, ""), {
				key: object.key,
				sourceUrl,
			});
		}
	} catch (error) {
		console.warn("[App Catalog Sync] Could not list stored catalog assets", {
			exception: safeExceptionTopology(error),
		});
	}
	return stored;
}

async function copyCatalogAssetToR2(
	env: CloudflareEnv,
	sourceUrl: string | null | undefined,
	keyBase: string,
	stored: StoredCatalogAssets,
	unavailableKey?: string,
): Promise<NormalizedCatalogAsset> {
	if (!sourceUrl) return { url: null, normalized: false, status: "missing" };
	const trimmed = sourceUrl.trim();
	if (!trimmed) return { url: null, normalized: false, status: "missing" };
	if (isTedixCatalogAssetUrl(trimmed, assetsBaseUrl(env))) {
		return { url: trimmed, normalized: true, status: "already_normalized" };
	}
	const existing = stored.copies.get(keyBase);
	if (existing && existing.sourceUrl === trimmed.slice(0, 1024)) {
		return {
			url: `${assetsBaseUrl(env)}/${existing.key}`,
			normalized: true,
			status: "normalized",
		};
	}

	try {
		let bytes: ArrayBuffer;
		let metadata: { ext: string; contentType: string };

		if (trimmed.startsWith("data:image/")) {
			const match = trimmed.match(/^data:([^;,]+)(;base64)?,(.*)$/);
			if (!match) return { url: null, normalized: false, status: "invalid" };
			const contentType = match[1] ?? "image/png";
			const isBase64 = Boolean(match[2]);
			const payload = match[3] ?? "";
			const text = isBase64 ? atob(payload) : decodeURIComponent(payload);
			bytes = Uint8Array.from(text, (char) => char.charCodeAt(0)).buffer;
			metadata = extensionFromContentType(contentType, trimmed);
		} else if (
			trimmed.startsWith("http://") ||
			trimmed.startsWith("https://")
		) {
			// The declared URL identifies the source snapshot asset. Reuse
			// its result across imports while allowing a new URL to be tried.
			const sourceHash = unavailableKey ? await sha256Hex(trimmed) : null;
			if (
				unavailableKey &&
				stored.unavailable.get(unavailableKey) === sourceHash
			) {
				return { url: null, normalized: false, status: "missing" };
			}
			const signal = AbortSignal.timeout(CATALOG_ASSET_FETCH_TIMEOUT_MS);
			const response = await fetch(trimmed, {
				headers: {
					accept:
						"image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
					"user-agent": "TedixCatalogAssetSync/1.0",
				},
				signal,
			});
			if (!response.ok) {
				await response.body?.cancel();
				// Private object stores can return 403 for absent keys.
				if (
					unavailableKey &&
					sourceHash &&
					[403, 404, 410].includes(response.status)
				) {
					await env.R2_BUCKET.put(unavailableKey, "", {
						customMetadata: { unavailableSourceHash: sourceHash },
					});
					return { url: null, normalized: false, status: "missing" };
				}
				console.warn(
					`[App Catalog Sync] Asset fetch failed ${response.status}: ${trimmed}`,
				);
				return { url: null, normalized: false, status: "fetch_failed" };
			}
			const body = await readBytesCapped(
				response,
				MAX_CATALOG_ASSET_BYTES,
				signal,
			);
			if (body === null) {
				if (!response.bodyUsed)
					void response.body?.cancel().catch(() => undefined);
				return { url: null, normalized: false, status: "invalid" };
			}
			bytes = body.buffer;
			metadata = extensionFromContentType(
				response.headers.get("content-type") ?? "",
				trimmed,
			);
		} else {
			return { url: null, normalized: false, status: "invalid" };
		}

		if (bytes.byteLength < 64 || bytes.byteLength > MAX_CATALOG_ASSET_BYTES) {
			return { url: null, normalized: false, status: "invalid" };
		}

		const key = `${keyBase}.${metadata.ext}`;
		await env.R2_BUCKET.put(key, bytes, {
			httpMetadata: {
				contentType: metadata.contentType,
				cacheControl: "public, max-age=31536000, immutable",
			},
			customMetadata: {
				sourceUrl: trimmed.slice(0, 1024),
				normalizedAt: new Date().toISOString(),
			},
		});

		return {
			url: `${assetsBaseUrl(env)}/${key}`,
			normalized: true,
			status: "normalized",
		};
	} catch (error) {
		console.warn(
			`[App Catalog Sync] Failed to normalize catalog asset ${trimmed}`,
			{ exception: safeExceptionTopology(error) },
		);
		return { url: null, normalized: false, status: "fetch_failed" };
	}
}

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

async function copyFallbackFaviconToR2(
	env: CloudflareEnv,
	input: SyncCatalogAppInput,
	keyBase: string,
	stored: StoredCatalogAssets,
): Promise<NormalizedCatalogAsset> {
	const domain = resolveBrandDomain(input);
	if (!domain) return { url: null, normalized: false, status: "missing" };
	return copyCatalogAssetToR2(
		env,
		`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=256`,
		keyBase,
		stored,
		`${keyBase}.favicon-unavailable`,
	);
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

function resolveBrandDomain(input: SyncCatalogAppInput): string | null {
	for (const candidate of [input.website, input.baseUrl, input.storeUrl]) {
		if (!candidate) continue;
		try {
			const parsed = new URL(candidate);
			return parsed.hostname.replace(/^www\./, "");
		} catch {}
	}
	return null;
}
