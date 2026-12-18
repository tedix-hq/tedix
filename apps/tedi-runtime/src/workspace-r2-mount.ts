import {
	R2Bucket,
	type EagerMount,
	type MountWriteAPI,
	type R2BucketBinding,
} from "@cloudflare/computer";
import { VFS_ROOT } from "./workspace-paths";

/**
 * Read-only mirror of the tedi's portable R2 layer, mounted into the
 * VFS so workspace tools (read/grep/find/bash) can see the identity
 * prefix without a bespoke fetch. Callers address it as `.r2/...`.
 */
export const R2_MOUNT_ROOT = `${VFS_ROOT}/.r2`;
/**
 * Only canonical identity keys belong in the projection. The per-tedi R2
 * prefix also contains generated artifacts and turn summaries; mounting that
 * whole prefix makes unrelated growth capable of disabling every workspace
 * tool at mount time.
 */
const R2_IDENTITY_KEYS = [
	"SOUL.md",
	"IDENTITY.md",
	"USER.md",
	"AGENTS.md",
	"TOOLS.md",
	"MEMORY.md",
	"memory/MEMORY.md",
] as const;

/** Materialization bounds: identity files are small; cap defensively. */
const R2_MOUNT_MAX_BYTES = 8 * 1024 * 1024;
const R2_MOUNT_MAX_ENTRIES = R2_IDENTITY_KEYS.length;

/**
 * Late-bound source for the R2 identity mount. Resolved at
 * materialization time (first workspace fs access), not construction,
 * because the DO learns its tedi identity asynchronously. Return null
 * to mount nothing (unbound/test environments) — the `.r2/` root then
 * stays an empty read-only directory.
 */
export type R2IdentityMountBucket = R2BucketBinding;

export type R2IdentityMountSource = () => Promise<{
	bucket: R2BucketBinding;
	prefix: string;
} | null>;

/**
 * R2 mounts are one-shot projections with no sync-back API. Live identity reads
 * use the Artifacts/R2 storage owners; this read-only projection serves tools.
 */
export function r2IdentityMount(source: R2IdentityMountSource): EagerMount {
	return {
		kind: "tedix-r2-identity",
		mode: "read-only",
		strategy: "eager",
		maxBytes: R2_MOUNT_MAX_BYTES,
		maxEntries: R2_MOUNT_MAX_ENTRIES,
		async materialize(api: MountWriteAPI): Promise<void> {
			const resolved = await source();
			if (!resolved) {
				console.warn(
					"[workspace-fs] r2 identity mount: no source resolved; mounting empty",
				);
				return;
			}
			// Keep the upstream R2 mount provider, but present it a bounded view of
			// the bucket. A tedi prefix also owns artifacts/ and turn summaries;
			// those are not identity and can easily exceed the provider's mount
			// entry ceiling. Exact-prefix listings preserve the native provider's
			// streaming materializer without broad-scanning or projecting noise.
			const identityBucket: R2BucketBinding = {
				async list() {
					const candidates = await Promise.all(
						R2_IDENTITY_KEYS.map(async (relativeKey) => {
							const key = `${resolved.prefix}${relativeKey}`;
							const page = await resolved.bucket.list({
								prefix: key,
								limit: 100,
							});
							return page.objects.find((object) => object.key === key) ?? null;
						}),
					);
					const objects = candidates.filter(
						(object): object is { key: string; size: number } =>
							object !== null,
					);
					return { objects, truncated: false };
				},
				get: (key) => resolved.bucket.get(key),
			};
			const inner = R2Bucket(identityBucket, {
				prefix: resolved.prefix,
				mode: "read-only",
				maxBytes: R2_MOUNT_MAX_BYTES,
				maxEntries: R2_MOUNT_MAX_ENTRIES,
			});
			await inner.materialize(api);
		},
	};
}
