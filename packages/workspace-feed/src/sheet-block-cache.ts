import type { SheetBlockBucket } from "./sheet-block-chunks";
import type { Sheet, SheetBlockManifest } from "./sheet-block-manifest";

const BUCKET_IDENTITY = Symbol.for("tedix.storageBucketIdentity");

function bucketIdentity(bucket: SheetBlockBucket): object {
	return (bucket as { [BUCKET_IDENTITY]?: object })[BUCKET_IDENTITY] ?? bucket;
}

// Cache immutable content only; callers still resolve revision metadata and access.
const assembled = new Map<string, { bucket: object; json: string }>();
// The stored shape carries a workbook beside the flat projection, roughly
// doubling a sheet's JSON; the budget grew to hold the same working set.
const ASSEMBLED_MAX_BYTES = 16 * 1024 * 1024;
const ASSEMBLED_MAX_ENTRIES = 16;
let assembledBytes = 0;

export function assemblyKey(
	organizationId: string,
	manifest: SheetBlockManifest,
) {
	return JSON.stringify([organizationId, manifest]);
}

export function cachedSheet(
	bucket: SheetBlockBucket,
	key: string,
): Sheet | undefined {
	const cached = assembled.get(key);
	if (cached?.bucket !== bucketIdentity(bucket)) return undefined;
	assembled.delete(key);
	assembled.set(key, cached);
	// Never let a caller's patch mutate the cached revision or its history.
	return JSON.parse(cached.json) as Sheet;
}

export function rememberSheet(
	bucket: SheetBlockBucket,
	key: string,
	content: Sheet,
) {
	const json = JSON.stringify(content);
	const size = (key.length + json.length) * 2;
	if (size > ASSEMBLED_MAX_BYTES) return;
	const previous = assembled.get(key);
	if (previous) {
		assembledBytes -= (key.length + previous.json.length) * 2;
		assembled.delete(key);
	}
	while (
		assembled.size &&
		(assembledBytes + size > ASSEMBLED_MAX_BYTES ||
			assembled.size >= ASSEMBLED_MAX_ENTRIES)
	) {
		const oldest = assembled.keys().next().value!;
		assembledBytes -= (oldest.length + assembled.get(oldest)!.json.length) * 2;
		assembled.delete(oldest);
	}
	assembled.set(key, { bucket: bucketIdentity(bucket), json });
	assembledBytes += size;
}
