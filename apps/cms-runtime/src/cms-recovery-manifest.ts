export const CAPTURE_MEDIA_PAGE_SIZE = 10;
export const MAX_CAPTURE_MEDIA_PAGES = 1000;
export const MAX_CAPTURE_MEDIA_OBJECTS =
	CAPTURE_MEDIA_PAGE_SIZE * MAX_CAPTURE_MEDIA_PAGES;

export interface CmsRecoveryParams {
	siteId: string;
	slug: string;
	captureId: string;
}

export const CMS_RECOVERY_DIGEST_ALGORITHM = "cms-site-sqlite-v2" as const;

interface CmsRecoveryManifestBase {
	siteId: string;
	slug: string;
	captureId: string;
	capturedAt: string;
	retainUntil: string;
	bookmark: string;
	bundle: { version: number; etag: string };
	media: {
		count: number;
		bytes: number;
		sourceInventorySha256: string;
		pageCount: number;
	};
}

export interface CmsRecoveryManifestV1 extends CmsRecoveryManifestBase {
	version: 1;
}

export interface CmsRecoveryManifestV2 extends CmsRecoveryManifestBase {
	version: 2;
	digestAlgorithm: typeof CMS_RECOVERY_DIGEST_ALGORITHM;
	databaseDigest: string;
}

export type CmsRecoveryManifest = CmsRecoveryManifestV1 | CmsRecoveryManifestV2;

export type CmsRecoveryControlState =
	| "queued"
	| "running"
	| "verified"
	| "failed"
	| "purging"
	| "purged";

export interface CmsRecoveryControl {
	version: 1;
	siteId: string;
	slug: string;
	captureId: string;
	createdAt: string;
	state: CmsRecoveryControlState;
}

function validRecoveryTime(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function isCmsRecoveryManifest(
	value: unknown,
	identity: { siteId: string; slug: string; captureId: string },
): value is CmsRecoveryManifest {
	if (!value || typeof value !== "object") return false;
	const m = value as Partial<CmsRecoveryManifestBase> & {
		version?: unknown;
		digestAlgorithm?: unknown;
		databaseDigest?: unknown;
	};
	return (
		(m.version === 1 ||
			(m.version === 2 &&
				m.digestAlgorithm === CMS_RECOVERY_DIGEST_ALGORITHM &&
				typeof m.databaseDigest === "string" &&
				/^[0-9a-f]{64}$/.test(m.databaseDigest))) &&
		m.siteId === identity.siteId &&
		m.slug === identity.slug &&
		m.captureId === identity.captureId &&
		validRecoveryTime(m.capturedAt) &&
		validRecoveryTime(m.retainUntil) &&
		Date.parse(m.retainUntil) > Date.parse(m.capturedAt) &&
		Date.parse(m.retainUntil) - Date.parse(m.capturedAt) <=
			29 * 24 * 60 * 60 * 1000 &&
		Date.parse(m.capturedAt) <= Date.now() + 5 * 60 * 1000 &&
		typeof m.bookmark === "string" &&
		m.bookmark.length > 0 &&
		!!m.bundle &&
		Number.isSafeInteger(m.bundle.version) &&
		typeof m.bundle.etag === "string" &&
		m.bundle.etag.length > 0 &&
		!!m.media &&
		Number.isSafeInteger(m.media.count) &&
		m.media.count >= 0 &&
		Number.isSafeInteger(m.media.bytes) &&
		m.media.bytes >= 0 &&
		Number.isSafeInteger(m.media.pageCount) &&
		m.media.pageCount >= 1 &&
		m.media.pageCount <= MAX_CAPTURE_MEDIA_PAGES &&
		m.media.count <= MAX_CAPTURE_MEDIA_OBJECTS &&
		typeof m.media.sourceInventorySha256 === "string" &&
		/^[0-9a-f]{64}$/.test(m.media.sourceInventorySha256)
	);
}

export function isCmsRecoveryControl(
	value: unknown,
	identity: { siteId: string; slug: string; captureId: string },
): value is CmsRecoveryControl {
	if (!value || typeof value !== "object") return false;
	const c = value as Partial<CmsRecoveryControl>;
	return (
		c.version === 1 &&
		c.siteId === identity.siteId &&
		c.slug === identity.slug &&
		c.captureId === identity.captureId &&
		validRecoveryTime(c.createdAt) &&
		Date.parse(c.createdAt) <= Date.now() + 5 * 60 * 1000 &&
		["queued", "running", "verified", "failed", "purging", "purged"].includes(
			c.state ?? "",
		)
	);
}
