import type { SkillDocumentEntry } from "./skill-document";

export type SkillSnapshotEntry = SkillDocumentEntry;

export interface SkillSnapshotCacheKeyInput {
	appId: string;
	appSlug: string;
	/** Org the apiClient authenticates as; listByApp/listByOrg are org-scoped. */
	orgId: string | undefined;
	/** Personalizes listByApp (readableSkillCondition + supersedes). */
	tediId: string | undefined;
	/** guidanceSkillApps config — different sets yield different snapshots. */
	guidanceSlugs: readonly string[] | undefined;
	/** Deployment fingerprint (WORKER_VERSION.id ?? GIT_SHA) — busts on deploy. */
	fingerprint: string;
}

export function skillSnapshotCacheKey(
	input: SkillSnapshotCacheKeyInput,
): string {
	return JSON.stringify({
		appId: input.appId,
		appSlug: input.appSlug,
		orgId: input.orgId ?? "no-org",
		tediId: input.tediId ?? "",
		guidanceSlugs: [...(input.guidanceSlugs ?? [])].sort(),
		fingerprint: input.fingerprint,
	});
}

// Compact, fixed-length hash for the L2 request URL — the raw key is a JSON blob
// that for large guidance sets could be long. cyrb53 (mirrors the aggregate
// cache's hashAggregateCacheKey); not a security hash, just a bounded cache key.
export function hashSnapshotKey(key: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < key.length; i++) {
		const ch = key.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
	h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
	h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0))
		.toString(16)
		.padStart(14, "0");
}

export function skillSnapshotL2Request(key: string): Request {
	return new Request(
		`https://skill-snapshot.mcp.tedix.internal/v1/${hashSnapshotKey(key)}`,
	);
}
