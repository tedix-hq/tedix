import { isRecord } from "@tedix/api-contract/utils/is-record";

/** Operators write this object when they designate the disposable drill site,
 * so live CMS record IDs stay in recovery storage rather than source. */
export const CMS_SITE_DRILL_CONFIG_KEY = "recovery/site-drills/config.json";

/** instanceId pins the configured drill's single Workflow run; rotate it with
 * each fresh drill site so a completed instance cannot silently gate a rerun. */
export interface CmsSiteDrillIdentity {
	version: 1;
	siteId: string;
	slug: string;
	captureId: string;
	instanceId: string;
}

function isCmsSiteDrillIdentity(value: unknown): value is CmsSiteDrillIdentity {
	if (!isRecord(value)) return false;
	const candidate = value as Partial<CmsSiteDrillIdentity>;
	return (
		candidate.version === 1 &&
		typeof candidate.siteId === "string" &&
		/^[0-9a-f-]{36}$/.test(candidate.siteId) &&
		typeof candidate.slug === "string" &&
		/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(candidate.slug) &&
		typeof candidate.captureId === "string" &&
		/^[0-9a-f-]{36}$/.test(candidate.captureId) &&
		typeof candidate.instanceId === "string" &&
		candidate.instanceId.length > 0
	);
}

export async function readDrillJson(
	object: R2ObjectBody,
	invalidMessage: string,
): Promise<unknown> {
	try {
		return await object.json();
	} catch (error) {
		if (error instanceof SyntaxError) throw new Error(invalidMessage);
		throw error;
	}
}

/** The configured drill site, or null when no drill is designated. A stored
 * object that does not parse is a corrupt configuration, not an absent one. */
export async function readSiteDrillIdentity(
	storage: R2Bucket,
): Promise<CmsSiteDrillIdentity | null> {
	const object = await storage.get(CMS_SITE_DRILL_CONFIG_KEY);
	if (!object) return null;
	const invalidMessage = "CMS site restore drill configuration invalid";
	const value = await readDrillJson(object, invalidMessage);
	if (!isCmsSiteDrillIdentity(value)) throw new Error(invalidMessage);
	return value;
}

export function cmsSiteDrillPrefix(
	drill: Pick<CmsSiteDrillIdentity, "siteId" | "captureId">,
): string {
	return `recovery/site-drills/${drill.siteId}/${drill.captureId}/`;
}
