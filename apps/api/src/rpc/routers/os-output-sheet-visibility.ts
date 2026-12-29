import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import {
	mapOsOutputRow,
	outputLibraryRowsFromIndex,
} from "../../services/os-output-library";
import type { OsOutputRevisionMetadataRow } from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import { isOsWorkspaceVisibleTo } from "@tedix/db/queries/os-workspaces/workspaces";
import { listWorkspaceOutputIndexSheets } from "@tedix/db/queries/workspace-feed/read";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { resolveOsWorkspaceContentViewer } from "../../services/os-workspace-visibility";
import { queryDb } from "./workspace-request-context";

/**
 * Reuse already-authorized workspaces to list current sheets from
 * `workspace_output_index` in one batched core query without waking
 * WorkspaceDO objects.
 */
export async function listVisibleWorkspaceSheets(
	context: BaseContext,
	workspaces: readonly {
		id: string;
		organizationId: string;
		visibility: "org" | "private";
		ownerUserId: string | null;
	}[],
	limit = 200,
) {
	const organizationId = requireOrgId(context);
	const viewer = await resolveOsWorkspaceContentViewer(context);
	const visibleIds: string[] = [];
	for (const workspace of workspaces) {
		if (workspace.organizationId !== organizationId)
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		if (isOsWorkspaceVisibleTo(workspace, viewer))
			visibleIds.push(workspace.id);
	}
	const indexed = await listWorkspaceOutputIndexSheets(
		queryDb(context),
		{ organizationId, workspaceIds: visibleIds },
		limit,
	);
	const byWorkspace = new Map<
		string,
		{
			items: OsOutput[];
			revisions: Map<string, OsOutputRevisionMetadataRow>;
			truncated: boolean;
		}
	>();
	for (const workspaceId of visibleIds) {
		const entry = indexed.get(workspaceId) ?? { items: [], truncated: false };
		const items: OsOutput[] = [];
		const revisions = new Map<string, OsOutputRevisionMetadataRow>();
		for (const row of entry.items) {
			const mapped = outputLibraryRowsFromIndex({
				index: row,
				uploadedFile: null,
				workspace: null,
			});
			items.push(mapOsOutputRow(mapped.output));
			revisions.set(mapped.output.id, mapped.revision);
		}
		byWorkspace.set(workspaceId, {
			items,
			revisions,
			truncated: entry.truncated,
		});
	}
	return byWorkspace;
}
