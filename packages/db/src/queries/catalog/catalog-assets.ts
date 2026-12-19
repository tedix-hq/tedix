import { isRecord } from "@tedix/api-contract/utils/is-record";

export function isTedixCatalogAssetUrl(
	url: unknown,
	assetBaseUrl?: string,
): boolean {
	if (typeof url !== "string" || !assetBaseUrl) return false;
	try {
		const asset = new URL(url);
		const base = new URL(assetBaseUrl);
		return (
			(asset.protocol === "https:" || asset.protocol === "http:") &&
			asset.origin === base.origin &&
			asset.pathname.startsWith(
				`${base.pathname.replace(/\/$/, "")}/app_catalog/`,
			)
		);
	} catch {
		return false;
	}
}

export function isExternalCatalogLogoUrl(
	url: unknown,
	assetBaseUrl?: string,
): boolean {
	return (
		typeof url === "string" &&
		/^https?:\/\//i.test(url.trim()) &&
		!isTedixCatalogAssetUrl(url, assetBaseUrl)
	);
}

export function incomingLogoRepairFailed(
	rawData: Record<string, unknown> | null | undefined,
): boolean {
	if (!isRecord(rawData?.quality)) return false;
	const status = rawData.quality.logoStatus;
	return (
		status === "fetch_failed" || status === "missing" || status === "invalid"
	);
}

export function renderableLogoUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (/^https?:\/\//i.test(trimmed)) return trimmed;
	if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(trimmed)) return trimmed;
	return null;
}
