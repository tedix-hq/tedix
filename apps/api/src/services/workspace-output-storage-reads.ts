import { trackCoreStoreWork } from "@tedix/db/core-store/scope";
import type {
	ListOsOutputsOptions,
	ListWorkspaceOutputSummariesOptions,
} from "@tedix/db/queries/durable-sqlite/os-outputs";
import {
	getOsWorkspace,
	isOsWorkspaceVisibleTo,
	type OsWorkspaceScopeParams,
	type OsWorkspaceViewer,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import {
	getWorkspaceOutputIndexRevision,
	listWorkspaceOutputLibrary,
} from "@tedix/db/queries/workspace-feed/read";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import type { TenantScope } from "@tedix/db/tenant-scope";
import { waitUntil } from "cloudflare:workers";
import { outputLibraryRowsFromIndex } from "./os-output-library";
import {
	getWorkspaceOutputRuntime,
	type OutputScope,
	readWorkspaceOutputLocation,
} from "./workspace-output-storage-runtime";

/** The caller already checked workspace access; read its current file in one RPC. */
export async function readCurrentOutputRow(
	db: DbQueryClient,
	params: OsWorkspaceScopeParams & { outputId: string },
) {
	const result = await getWorkspaceOutputRuntime().outputQuery(params, {
		op: "current",
		outputId: params.outputId,
	});
	if (result)
		await markRowsRead(db, params.organizationId, "output", [params.outputId]);
	return result;
}

export async function getOsOutput(
	db: DbQueryClient,
	{ organizationId, outputId, workspaceId }: OutputScope,
) {
	const scope = await readWorkspaceOutputLocation(db, organizationId, outputId);
	if (!scope) return undefined;
	if (workspaceId && scope.workspaceId !== workspaceId) return undefined;
	return getOsOutputInWorkspace(db, scope, outputId);
}

/** Read the owning object directly when workspace access is already checked. */
export async function getOsOutputInWorkspace(
	db: DbQueryClient,
	scope: OsWorkspaceScopeParams,
	outputId: string,
) {
	const row = await getWorkspaceOutputRuntime().outputQuery(scope, {
		op: "get",
		outputId,
		hideRemovedFile: true,
	});
	if (row) await markRowsRead(db, scope.organizationId, "output", [outputId]);
	return row;
}

export async function listOsOutputs(
	...args: [
		db: DbQueryClient,
		scope: TenantScope,
		viewer: OsWorkspaceViewer,
		options?: ListOsOutputsOptions,
		workspace?: Pick<
			OsWorkspaceRow,
			"id" | "organizationId" | "visibility" | "ownerUserId"
		>,
	]
) {
	const [db, scope, viewer, options = {}, knownWorkspace] = args;
	let objectRows;
	if (scope.workspaceId) {
		const workspace =
			knownWorkspace ??
			(await getOsWorkspace(db, {
				organizationId: scope.organizationId,
				workspaceId: scope.workspaceId,
			}));
		if (
			!workspace ||
			workspace.id !== scope.workspaceId ||
			workspace.organizationId !== scope.organizationId ||
			!isOsWorkspaceVisibleTo(workspace, viewer)
		)
			return [];
		objectRows = await getWorkspaceOutputRuntime().outputQuery(
			{ organizationId: scope.organizationId, workspaceId: scope.workspaceId },
			{ op: "list", options },
		);
	} else {
		const indexed = await listWorkspaceOutputLibrary(
			db,
			{ organizationId: scope.organizationId, viewer },
			options,
		);
		objectRows = indexed.map((row) => outputLibraryRowsFromIndex(row).output);
	}
	const rows = objectRows
		.sort(
			(a, b) =>
				Number(b.pinnedAt != null) - Number(a.pinnedAt != null) ||
				b.updatedAt.localeCompare(a.updatedAt) ||
				b.id.localeCompare(a.id),
		)
		.slice(0, options.limit ?? 100);
	markOutputListRead(db, scope.organizationId, rows);
	return rows;
}

/** Caller has already authorized the workspace; return lightweight file metadata. */
export async function listWorkspaceOutputSummaries(
	db: DbQueryClient,
	scope: OsWorkspaceScopeParams,
	options?: ListWorkspaceOutputSummariesOptions,
) {
	const rows = await getWorkspaceOutputRuntime().outputQuery(scope, {
		op: "listSummaries",
		options,
	});
	markOutputListRead(db, scope.organizationId, rows);
	return rows;
}

function markOutputListRead(
	db: DbQueryClient,
	organizationId: string,
	rows: readonly { id: string }[],
) {
	// The list does not wait for its read marks.
	const marked = markRowsRead(
		db,
		organizationId,
		"output",
		rows.map(({ id }) => id),
	);
	trackCoreStoreWork(marked);
	waitUntil(marked);
}

/** One saved revision, by its id or by its number within a file. */
export type OutputRevisionSelector =
	| (TenantScope & { revisionId: string })
	| (OutputScope & { revision: number });

/**
 * Finds the revision's workspace and reads its row there; the body stays in
 * R2. A caller that already holds the output passes its `workspaceId` with the
 * `revisionId`: the revision index is filled by the feed publish, which a save
 * no longer waits for, so a save straight after another would miss it.
 */
export async function readOutputRevisionRow(
	db: DbQueryClient,
	params: OutputRevisionSelector,
) {
	const store = getWorkspaceOutputRuntime();
	const { organizationId } = params;
	const byId = "revisionId" in params;
	const scope = byId
		? params.workspaceId
			? { organizationId, workspaceId: params.workspaceId }
			: await getWorkspaceOutputIndexRevision(db, params)
		: await readWorkspaceOutputLocation(db, organizationId, params.outputId);
	if (!scope) return undefined;
	const row = await store.outputQuery(
		{ organizationId: scope.organizationId, workspaceId: scope.workspaceId },
		byId
			? { op: "revision", revisionId: params.revisionId }
			: {
					op: "revisionByNumber",
					outputId: params.outputId,
					revision: params.revision,
				},
	);
	if (row) await markRowsRead(db, organizationId, "output", [row.outputId]);
	return row;
}

export async function listOsOutputRevisions(
	...args: [
		db: DbQueryClient,
		params: OutputScope,
		options?: { limit?: number; beforeRevision?: number; namedOnly?: boolean },
	]
) {
	const store = getWorkspaceOutputRuntime();
	const scope = await readWorkspaceOutputLocation(
		args[0],
		args[1].organizationId,
		args[1].outputId,
	);
	const rows = scope
		? await store.outputQuery(scope, {
				op: "history",
				outputId: args[1].outputId,
				options: args[2],
			})
		: [];
	if (rows.length > 0)
		await markRowsRead(args[0], args[1].organizationId, "output", [
			args[1].outputId,
		]);
	return rows;
}

/** Folder paths in use inside one workspace's file list. */
export async function listOsOutputFolders(
	...args: [db: DbQueryClient, params: OsWorkspaceScopeParams]
) {
	return getWorkspaceOutputRuntime().outputQuery(args[1], { op: "folders" });
}
