import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import {
	deleteOsWorkspace,
	deleteWorkspaceDocumentIndex,
	listOrganizationWorkspaceDeletionCandidates,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { deleteOutputAssets } from "./os-output-assets";
import { workspaceDocumentRuntime } from "./workspace-document-owner";

async function deleteWorkspaceFiles(bucket: R2Bucket, prefix: string) {
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, cursor, limit: 500 });
		const keys = page.objects.map(({ key }) => key);
		if (keys.some((key) => !key.startsWith(prefix)))
			throw new Error("Workspace file list escaped the workspace prefix");
		if (keys.length) await bucket.delete(keys);
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}

/** Callers authorize deletion and installation/share guards before this operation. */
export async function deleteWorkspaceWithDocuments(
	db: DbQueryClient,
	workspace: OsWorkspaceRow,
	workspaceFiles: R2Bucket,
	preferenceNamespace?: string,
) {
	const scope = {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
	};
	await deleteObjectWorkspaceDocuments(db, scope, workspaceFiles);
	return deleteOsWorkspace(db, { ...scope, preferenceNamespace });
}

/** Keep the directory and owner marker until both stores acknowledge cleanup. */
export async function deleteObjectWorkspaceDocuments(
	db: DbQueryClient,
	scope: { organizationId: string; workspaceId: string },
	workspaceFiles: R2Bucket,
) {
	const outputIds = await workspaceDocumentRuntime().outputQuery(scope, {
		op: "purge",
	});
	// An older Workspace DO may still return no IDs during a rolling deploy.
	for (const outputId of outputIds ?? []) {
		await deleteOutputAssets({
			organizationId: scope.organizationId,
			outputId,
		}).catch((error) => {
			console.warn("os_output_assets_delete_failed", {
				...scope,
				outputId,
				exception: safeExceptionTopology(error),
			});
			throw error;
		});
	}
	await deleteWorkspaceFiles(
		workspaceFiles,
		workspaceFileKey(scope.organizationId, scope.workspaceId, ""),
	).catch((error) => {
		console.warn("os_workspace_files_delete_failed", {
			...scope,
			exception: safeExceptionTopology(error),
		});
		throw error;
	});
	await deleteWorkspaceDocumentIndex(db, scope);
	return true;
}

export async function* organizationWorkspaceDeletionScopes(
	db: DbQueryClient,
	organizationId: string,
) {
	let afterId: string | undefined;
	for (;;) {
		const page = await listOrganizationWorkspaceDeletionCandidates(
			db,
			organizationId,
			afterId,
		);
		for (const workspace of page) {
			yield {
				organizationId,
				workspaceId: workspace.id,
			};
		}
		if (page.length < 100) return;
		afterId = page[page.length - 1]!.id;
	}
}
