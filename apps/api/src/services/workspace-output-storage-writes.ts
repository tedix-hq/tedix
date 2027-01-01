import { announceRevisionChange } from "@tedix/db/core-store/work-change";
import type { CreateOsOutputRevisionParams as ObjectRevisionParams } from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import type {
	ExpectedActiveOutput,
	ExpectedArchivedOutput,
	UpdateOsOutputPatch,
} from "@tedix/db/queries/durable-sqlite/os-outputs";
import type {
	OutputMetadataActivity,
	OutputTransferResult,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import type { CommitCollaborationOutputParams } from "@tedix/db/queries/os-workspaces/collaboration-merge";
import type { OsWorkspaceScopeParams } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	getWorkspaceOutputIndexCurrent,
	retireWorkspaceOutputIndex,
} from "@tedix/db/queries/workspace-feed/read";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { TenantScope } from "@tedix/db/tenant-scope";
import type {
	NewOsOutputRow,
	NewOsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { deleteOutputAssets } from "./os-output-assets";
import {
	getWorkspaceOutputRuntime,
	type OutputScope,
	readWorkspaceOutputLocation,
	refreshCommittedOutput,
} from "./workspace-output-storage-runtime";

type CreateOutputArgs = [
	db: DbQueryClient,
	scope: TenantScope,
	output: NewOsOutputRow,
	revision: NewOsOutputRevisionRow,
	/** Searchable text of the body; the workspace publishes it with the save. */
	excerpt?: string,
];
type RevisionParams = Omit<
	ObjectRevisionParams,
	"bodyR2Key" | "contentSha256" | "contentBytes"
> &
	Pick<
		NewOsOutputRevisionRow,
		"content" | "bodyR2Key" | "contentSha256" | "contentBytes"
	> &
	TenantScope & { expectedWorkspaceId?: string };

export type MoveOsOutputResult =
	| OutputTransferResult
	| { ok: false; reason: "source_not_ready" };

export async function moveOsOutput(
	_db: DbQueryClient,
	output: Pick<OsOutputRow, "id" | "organizationId" | "workspaceId">,
	targetWorkspaceId: string,
): Promise<MoveOsOutputResult> {
	const store = getWorkspaceOutputRuntime();
	const { organizationId, workspaceId } = output;
	if (!workspaceId) return { ok: false, reason: "source_not_ready" };
	return store.transferOutput(
		{ organizationId, workspaceId },
		output.id,
		targetWorkspaceId,
	);
}

export function requireWorkspaceOutputScope(scope: {
	organizationId: string;
	workspaceId?: string | null;
}) {
	if (!scope.workspaceId)
		throw new Error("Workspace output requires a workspace");
	return {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
	};
}

/** Commits the row of a file whose body is already stored. */
export async function createOutputRow(...args: CreateOutputArgs) {
	const [db, scope, output, revision, excerpt] = args;
	const store = getWorkspaceOutputRuntime();
	const bound = requireWorkspaceOutputScope({
		organizationId: scope.organizationId,
		workspaceId: output.workspaceId,
	});
	const created = await store.outputQuery(bound, {
		op: "create",
		output,
		revision,
		...(excerpt ? { excerpt } : {}),
	});
	// The object normally publishes during create. Repair the directory only
	// when that first publication was too slow or failed.
	const indexed = await readWorkspaceOutputLocation(
		db,
		bound.organizationId,
		output.id,
	).catch(() => undefined);
	if (indexed?.workspaceId !== bound.workspaceId)
		await refreshCommittedOutput(store, bound, output.id);
	return created;
}

/** Concurrent upload confirmations must preserve the document and any later edits. */
export async function ensureOsOutput(...args: CreateOutputArgs) {
	const [, scope, output] = args;
	const bound = requireWorkspaceOutputScope({
		organizationId: scope.organizationId,
		workspaceId: output.workspaceId,
	});
	const store = getWorkspaceOutputRuntime();
	const existing = () =>
		store.outputQuery(bound, { op: "get", outputId: output.id });
	if (!(await existing())) {
		try {
			await createOutputRow(...args);
			return;
		} catch (error) {
			// The object serializes inserts; another confirmation may have won.
			if (!(await existing())) throw error;
		}
	}
	await refreshCommittedOutput(store, bound, output.id);
}

/** Commits the row of a revision whose body is already stored. */
export async function createOutputRevisionRow(
	db: DbQueryClient,
	params: RevisionParams,
	excerpt?: string,
	lap?: (stage: string) => void,
) {
	const store = getWorkspaceOutputRuntime();
	const scope = await readWorkspaceOutputLocation(
		db,
		params.organizationId,
		params.outputId,
	);
	lap?.("commitLocationMs");
	if (!scope) throw new Error("Workspace output location is missing");
	if (
		params.expectedWorkspaceId &&
		scope.workspaceId !== params.expectedWorkspaceId
	)
		return { ok: false, reason: "revision_conflict" } as const;
	if (!params.bodyR2Key || !params.contentSha256 || params.contentBytes == null)
		throw new Error("Workspace output revision requires its stored R2 body");
	const result = await store.outputQuery(scope, {
		op: "revise",
		params: {
			...params,
			bodyR2Key: params.bodyR2Key,
			contentSha256: params.contentSha256,
			contentBytes: params.contentBytes,
		},
		...(excerpt ? { excerpt } : {}),
	});
	lap?.("commitMs");
	if (result.ok && result.revision.id === params.id && params.skillRunId)
		announceRevisionChange(params.organizationId);
	return result;
}

export async function updateOsOutput(
	db: DbQueryClient,
	params: OutputScope,
	patch: UpdateOsOutputPatch,
	options?: {
		activity: OutputMetadataActivity;
		expectedActive?: ExpectedActiveOutput;
		expectedArchived?: ExpectedArchivedOutput;
	},
) {
	const store = getWorkspaceOutputRuntime();
	const scope = await readWorkspaceOutputLocation(
		db,
		params.organizationId,
		params.outputId,
	);
	if (!scope) throw new Error("Workspace output location is missing");
	if (params.workspaceId && params.workspaceId !== scope.workspaceId)
		return undefined;
	return store.outputQuery(scope, {
		op: "update",
		outputId: params.outputId,
		patch,
		...options,
	});
}

/**
 * Rename a folder path inside one workspace; every file under the old path
 * (subfolders included) moves with it. Returns how many files moved, or null
 * if any resulting path would be too long.
 */
export async function renameOsOutputFolder(
	...args: [
		db: DbQueryClient,
		params: OsWorkspaceScopeParams,
		from: string,
		to: string,
	]
) {
	const [, params, from, to] = args;
	return getWorkspaceOutputRuntime().outputQuery(params, {
		op: "renameFolder",
		from,
		to,
	});
}

/**
 * Delete a folder path inside one workspace; its files return to the root.
 * Returns how many files came back.
 */
export async function deleteOsOutputFolder(
	...args: [db: DbQueryClient, params: OsWorkspaceScopeParams, path: string]
) {
	const [, params, path] = args;
	return getWorkspaceOutputRuntime().outputQuery(params, {
		op: "deleteFolder",
		path,
	});
}

export async function deleteOsOutput(
	...args: [db: DbQueryClient, params: OutputScope]
) {
	const [db, params] = args;
	const store = getWorkspaceOutputRuntime();
	const scope = await readWorkspaceOutputLocation(
		db,
		params.organizationId,
		params.outputId,
	);
	if (!scope) throw new Error("Workspace output location is missing");
	const removed = await store.outputQuery(scope, {
		op: "delete",
		outputId: params.outputId,
	});
	if (removed) await retireWorkspaceOutputIndex(db, params);
	// The file's images have no other owner. A failure leaves objects nothing
	// can reach, never a file without its images.
	if (removed)
		await deleteOutputAssets(params).catch((error) => {
			console.warn("os_output_assets_delete_failed", {
				outputId: params.outputId,
				exception: safeExceptionTopology(error),
			});
		});
	return removed;
}

/** Repair a stale archived entry through the workspace that owns its projection. */
export async function repairDeletedOsOutput(
	db: DbQueryClient,
	scope: OsWorkspaceScopeParams,
	outputId: string,
): Promise<boolean> {
	const store = getWorkspaceOutputRuntime();
	// Include removed uploads: a hidden row can still exist in the source.
	if (await store.outputQuery(scope, { op: "get", outputId })) return false;
	await store.refreshOutputProjection(scope, outputId);
	return !(await getWorkspaceOutputIndexCurrent(db, {
		organizationId: scope.organizationId,
		outputId,
	}));
}

export async function commitCollaborationOutput(
	params: CommitCollaborationOutputParams,
) {
	const scope = requireWorkspaceOutputScope(params.proposal);
	const result = await getWorkspaceOutputRuntime().outputQuery(scope, {
		op: "mergeProposal",
		...params,
	});
	if (result.ok)
		await refreshCommittedOutput(
			getWorkspaceOutputRuntime(),
			scope,
			params.proposal.documentId,
		);
	return result;
}
