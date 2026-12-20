import type { ListOsOutputsOptions } from "@tedix/db/queries/durable-sqlite/os-outputs";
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
	refreshCommittedOutput,
} from "./workspace-output-storage-runtime";

/** The caller already checked workspace access; read its current file in one RPC. */
export async function getOsOutputWithCurrentRevision(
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
		options?: ListOsOutputsOptions & { repairProjections?: boolean },
		workspace?: Pick<
			OsWorkspaceRow,
			"id" | "organizationId" | "visibility" | "ownerUserId"
		>,
	]
) {
	const [db, scope, viewer, options = {}, knownWorkspace] = args;
	const { repairProjections = true, ...queryOptions } = options;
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
		const store = getWorkspaceOutputRuntime();
		objectRows = await store.outputQuery(
			{ organizationId: scope.organizationId, workspaceId: scope.workspaceId },
			{ op: "list", options: queryOptions },
		);
		if (repairProjections) {
			// Repair projections a failed write may have left stale, after the
			// response: awaiting one refresh per file made every list cost seconds.
			const workspaceScope = {
				organizationId: scope.organizationId,
				workspaceId: scope.workspaceId,
			};
			const repairs = objectRows.map((row) =>
				refreshCommittedOutput(store, workspaceScope, row.id),
			);
			if (repairs.length) waitUntil(Promise.all(repairs));
		}
	} else {
		const indexed = await listWorkspaceOutputLibrary(
			db,
			{ organizationId: scope.organizationId, viewer },
			queryOptions,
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
	await markRowsRead(
		db,
		scope.organizationId,
		"output",
		rows.map((row) => row.id),
	);
	return rows;
}

/**
 * A caller that already holds the output passes its `workspaceId`. The
 * revision index is filled by the feed publish, which a save no longer waits
 * for, so a save straight after another would miss it.
 */
export async function getOsOutputRevision(
	...args: [
		db: DbQueryClient,
		params: TenantScope & { revisionId: string; workspaceId?: string },
	]
) {
	const store = getWorkspaceOutputRuntime();
	const { organizationId, revisionId, workspaceId } = args[1];
	const scope = workspaceId
		? { organizationId, workspaceId }
		: await getWorkspaceOutputIndexRevision(args[0], args[1]);
	const row = scope
		? await store.outputQuery(
				{
					organizationId: scope.organizationId,
					workspaceId: scope.workspaceId,
				},
				{ op: "revision", revisionId },
			)
		: undefined;
	if (row)
		await markRowsRead(args[0], organizationId, "output", [row.outputId]);
	return row;
}

export async function getOsOutputRevisionByNumber(
	...args: [db: DbQueryClient, params: OutputScope & { revision: number }]
) {
	const store = getWorkspaceOutputRuntime();
	const scope = await readWorkspaceOutputLocation(
		args[0],
		args[1].organizationId,
		args[1].outputId,
	);
	const row = scope
		? await store.outputQuery(scope, {
				op: "revisionByNumber",
				outputId: args[1].outputId,
				revision: args[1].revision,
			})
		: undefined;
	if (row)
		await markRowsRead(args[0], args[1].organizationId, "output", [
			args[1].outputId,
		]);
	return row;
}

export async function listOsOutputRevisions(
	...args: [
		db: DbQueryClient,
		params: OutputScope,
		options?: { limit?: number; beforeRevision?: number },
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

export async function getActiveSheetByTitle(
	...args: [
		db: DbQueryClient,
		params: OsWorkspaceScopeParams & { title: string },
	]
) {
	const row = await getWorkspaceOutputRuntime().outputQuery(
		{
			organizationId: args[1].organizationId,
			workspaceId: args[1].workspaceId,
		},
		{ op: "activeSheet", title: args[1].title },
	);
	if (row)
		await markRowsRead(args[0], args[1].organizationId, "output", [
			row.output.id,
		]);
	return row;
}
