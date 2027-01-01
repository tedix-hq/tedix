import { and, eq, sql } from "drizzle-orm";
import { OS_OUTPUT_FOLDER_PATH_MAX_LENGTH } from "@tedix/api-contract/utils/os-output-limits";
import { osOutputs } from "../../tenant-store/outputs-schema";
import { folderPathOrDescendant, outputFileNotRemoved } from "./os-outputs";
import type { TenantStoreDb } from "./tenant-store";

/** Distinct active folder paths in one workspace, sorted for display. */
export function listOsOutputFolders(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
): string[] {
	return db
		.selectDistinct({ folderPath: osOutputs.folderPath })
		.from(osOutputs)
		.where(
			and(
				eq(osOutputs.organizationId, scope.organizationId),
				eq(osOutputs.workspaceId, scope.workspaceId),
				eq(osOutputs.status, "active"),
				outputFileNotRemoved(),
				sql`${osOutputs.folderPath} is not null`,
			),
		)
		.all()
		.flatMap((row) => (row.folderPath ? [row.folderPath] : []))
		.sort((a, b) => a.localeCompare(b));
}

/**
 * Move every file in `from` (and its subfolders) to `to`. Subfolders come
 * along because their stored paths share the `from` prefix. Returns how many
 * files moved, or null if any resulting path would be too long.
 */
export function renameOsOutputFolder(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
	from: string,
	to: string,
): number | null {
	const subtree = and(
		eq(osOutputs.organizationId, scope.organizationId),
		eq(osOutputs.workspaceId, scope.workspaceId),
		folderPathOrDescendant(from),
	);
	const renamedPath = sql<string>`${to} || substr(${osOutputs.folderPath}, length(${from}) + 1)`;
	// Both statements are synchronous in the workspace object. Use JS length
	// to match the API schema: SQLite counts an emoji as one character.
	const paths = db
		.selectDistinct({ path: renamedPath })
		.from(osOutputs)
		.where(subtree)
		.all();
	if (paths.some(({ path }) => path.length > OS_OUTPUT_FOLDER_PATH_MAX_LENGTH))
		return null;

	return db
		.update(osOutputs)
		.set({
			folderPath: renamedPath,
			updatedAt: new Date().toISOString(),
		})
		.where(subtree)
		.returning({ id: osOutputs.id })
		.all().length;
}

/**
 * Remove a folder from the active list without deleting files. Archived files
 * retain their paths for restoration. Returns how many files moved to root.
 */
export function deleteOsOutputFolder(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
	path: string,
): number {
	const now = new Date().toISOString();
	return db
		.update(osOutputs)
		.set({ folderPath: null, updatedAt: now })
		.where(
			and(
				eq(osOutputs.organizationId, scope.organizationId),
				eq(osOutputs.workspaceId, scope.workspaceId),
				eq(osOutputs.status, "active"),
				folderPathOrDescendant(path),
			),
		)
		.returning({ id: osOutputs.id })
		.all().length;
}
