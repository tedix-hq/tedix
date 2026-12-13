import { executeOutputQuery } from "@tedix/db/queries/durable-sqlite/output-rpc";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import type {
	OsOutputRow,
	OsOutputRevisionRow,
} from "@tedix/db/tenant-store/outputs-schema";
import { migrateSheetBlocks } from "@tedix/workspace-feed/sheet-block-migration";
import { canonicalizeStoredOutputBody } from "@tedix/workspace-feed/output-body";
import {
	readOutputBody,
	readStoredBody,
	storeOutputBody,
	type OutputBodyBucket,
} from "./data-port-outputs";
import type { WorkspaceScope } from "./env";
import { fencedOutputBodyBucket } from "./output-storage-fence";

export interface WorkspaceCurrentOutput {
	output: OsOutputRow;
	revision: OsOutputRevisionRow;
}

/**
 * The same canonical read the API composes for a workspace app's outputs.read:
 * the current row pair, the stored R2 body verified against its digest and key,
 * sheet blocks migrated to the one content shape with the new pointer committed
 * by CAS, and the body hydrated back to the full content the caller parses.
 * Authorization stays with the caller; this answers only what this object owns.
 */
export async function readCurrentWorkspaceOutput(
	deps: {
		tenant: TenantStoreDb;
		bucket: OutputBodyBucket;
		/** The serialized `rebody` op so a migrated body's pointer swap still fences the revision. */
		rebody: (input: {
			revisionId: string;
			previousSha256: string;
			bodyR2Key: string;
			contentSha256: string;
			contentBytes: number;
		}) => Promise<boolean>;
	},
	scope: WorkspaceScope,
	outputId: string,
): Promise<WorkspaceCurrentOutput | undefined> {
	deps.bucket = fencedOutputBodyBucket(deps.bucket, scope.organizationId);
	const current = await executeOutputQuery(deps.tenant, scope, {
		op: "current",
		outputId,
	});
	if (!current) return undefined;
	const { output } = current;
	let revision = current.revision;
	const stored = await readStoredBody(deps.bucket, revision);
	let body = stored;
	let parsed: unknown;
	try {
		parsed = JSON.parse(stored);
	} catch {
		/* Plain text bodies are served as stored. */
	}
	if (parsed !== undefined) {
		if (
			parsed !== null &&
			typeof parsed === "object" &&
			(parsed as { sheetBlocks?: unknown }).sheetBlocks === 1
		) {
			const migrated = await migrateSheetBlocks(
				deps.bucket,
				scope.organizationId,
				body,
			);
			if (migrated) body = JSON.stringify(migrated);
		}
		const canonical = await canonicalizeStoredOutputBody(
			deps.bucket,
			scope.organizationId,
			body,
		);
		if (canonical) body = canonical;
		if (body !== stored && revision.contentSha256) {
			const storedBody = await storeOutputBody(
				deps.bucket,
				scope.organizationId,
				body,
			);
			const changed = await deps.rebody({
				revisionId: revision.id,
				previousSha256: revision.contentSha256,
				...storedBody,
			});
			if (!changed) {
				const fresh = await executeOutputQuery(deps.tenant, scope, {
					op: "revision",
					revisionId: revision.id,
				});
				if (!fresh || fresh.contentSha256 !== storedBody.contentSha256)
					throw new Error("Revision changed during migration; reopen the file");
			}
			revision = { ...revision, ...storedBody, content: "" };
		}
	}
	return {
		output,
		revision: {
			...revision,
			content: await readOutputBody(deps.bucket, revision, body),
		},
	};
}
