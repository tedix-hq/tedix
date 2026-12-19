import { env } from "cloudflare:workers";
import { withDeletionLedger } from "@tedix/db/core-store/deletion-ledger";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	organizationStorageFenceDeadline,
	shareOrganizationStorageFenceChecks,
	withOrganizationStorageWrite,
} from "@tedix/db/queries/deletion-inventory/storage-fence";
import type { OrganizationStorageSource } from "@tedix/db/schema/deletion-inventory";

const BUCKET_IDENTITY = Symbol.for("tedix.storageBucketIdentity");
const bucketOwners = new WeakMap<object, string>();

/** Underlying bucket reference for read-only immutable caches shared across fenced wrappers. */
export function storageBucketIdentity(bucket: object): object {
	return (bucket as { [BUCKET_IDENTITY]?: object })[BUCKET_IDENTITY] ?? bucket;
}

/** The ledger's primary, independent of request replicas and core placement. */
function withStorageLedger<T>(fn: (ledger: DbQueryClient) => Promise<T>) {
	return withDeletionLedger(env, (ledger) => {
		if (env.IDENTITY_ROUTING_KV)
			shareOrganizationStorageFenceChecks(ledger, env.IDENTITY_ROUTING_KV);
		return fn(ledger);
	});
}

export function organizationStorageWrite<T>(
	organizationId: string,
	source: OrganizationStorageSource,
	write: () => Promise<T>,
) {
	return withStorageLedger((ledger) =>
		withOrganizationStorageWrite(ledger, organizationId, source, write),
	);
}

/** The shared fence deadline for Workers on the same ledger without the share KV. */
export function organizationStorageWriteDeadline(organizationId: string) {
	return withStorageLedger((ledger) =>
		organizationStorageFenceDeadline(ledger, organizationId),
	);
}

/** Preserve each bucket's narrower structural interface and native receiver. */
export function fencedOrganizationBucket<T extends object>(
	bucket: T,
	organizationId: string,
): T {
	if (bucketOwners.get(bucket) === organizationId) return bucket;
	const identity = storageBucketIdentity(bucket);
	const fenced = new Proxy(bucket, {
		get(target, property) {
			if (property === BUCKET_IDENTITY) return identity;
			const value = Reflect.get(target, property, target);
			if (property === "put" && typeof value === "function")
				return (...args: unknown[]) =>
					organizationStorageWrite(organizationId, "r2", () =>
						value.apply(target, args),
					);
			if (
				property === "createMultipartUpload" ||
				property === "resumeMultipartUpload"
			)
				throw new Error(
					"Organization storage requires a fenced single-object write",
				);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	bucketOwners.set(fenced, organizationId);
	return fenced;
}
