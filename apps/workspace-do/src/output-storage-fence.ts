import { env } from "cloudflare:workers";
import { withDeletionLedger } from "@tedix/db/core-store/deletion-ledger";
import { withOrganizationStorageWrite } from "@tedix/db/queries/deletion-inventory/storage-fence";
import type { OutputBodyBucket } from "./data-port-output-body";

const owners = new WeakMap<object, string>();

/** Includes sheet-block migration writes made before the document's serialized commit. */
export function fencedOutputBodyBucket(
	bucket: OutputBodyBucket,
	organizationId: string,
): OutputBodyBucket {
	if (owners.get(bucket) === organizationId) return bucket;
	const fenced: OutputBodyBucket = {
		get: bucket.get.bind(bucket),
		put: (...args) =>
			withDeletionLedger(env, (ledger) =>
				withOrganizationStorageWrite(ledger, organizationId, "r2", () =>
					bucket.put(...args),
				),
			),
	};
	owners.set(fenced, organizationId);
	return fenced;
}
