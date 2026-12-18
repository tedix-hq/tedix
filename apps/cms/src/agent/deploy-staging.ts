/**
 * Staging directory for a workflow instance. The multi-file bundle is stored
 * as a manifest plus one immutable R2 object per source/static file.
 */
export function stagingPrefix(orgSlug: string, jobId: string): string {
	return `themes/${orgSlug}/staging/${jobId}`;
}

export function stagingManifestKey(orgSlug: string, jobId: string): string {
	return `${stagingPrefix(orgSlug, jobId)}/manifest.json`;
}

export function stagingFileKey(
	orgSlug: string,
	jobId: string,
	path: string,
): string {
	return `${stagingPrefix(orgSlug, jobId)}/files/${path}`;
}

export function stagingStaticKey(
	orgSlug: string,
	jobId: string,
	filename: string,
): string {
	return `${stagingPrefix(orgSlug, jobId)}/static/${filename}`;
}

/**
 * Delete staging inputs only after every publish attempt and the health check
 * have settled. Calling this inside `publish-bundle` would let an attempt that
 * completed its external writes but failed before durable step commit destroy
 * the immutable inputs needed by the next retry.
 */
export async function cleanupStagedBundle(
	storage: R2Bucket,
	orgSlug: string,
	jobId: string,
): Promise<number> {
	const manifestKey = stagingManifestKey(orgSlug, jobId);
	const staticManifestKey = `${stagingPrefix(orgSlug, jobId)}/static-manifest.json`;
	const [manifestObj, staticManifestObj] = await Promise.all([
		storage.get(manifestKey),
		storage.get(staticManifestKey),
	]);
	const [files, filenames] = await Promise.all([
		readManifestStrings(manifestObj, "files"),
		readManifestStrings(staticManifestObj, "filenames"),
	]);
	const keys = [
		...files.map((path) => stagingFileKey(orgSlug, jobId, path)),
		...filenames.map((filename) => stagingStaticKey(orgSlug, jobId, filename)),
	];
	// R2 accepts at most 1,000 keys per delete. Keep manifests until every
	// input is removed so a retry can still discover partially cleaned inputs.
	for (let offset = 0; offset < keys.length; offset += 1_000) {
		await storage.delete(keys.slice(offset, offset + 1_000));
	}
	await storage.delete([manifestKey, staticManifestKey]);
	return keys.length + 2;
}

// A corrupt manifest must not abort cleanup: keep only string entries and let
// the caller still delete both manifest keys.
async function readManifestStrings(
	object: R2ObjectBody | null,
	field: string,
): Promise<string[]> {
	if (!object) return [];
	let parsed: unknown;
	try {
		parsed = await object.json();
	} catch {
		return [];
	}
	const value =
		parsed && typeof parsed === "object"
			? (parsed as Record<string, unknown>)[field]
			: undefined;
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: [];
}
