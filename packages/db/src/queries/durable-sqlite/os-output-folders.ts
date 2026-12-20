import { and, eq, sql } from "drizzle-orm";
import { OS_OUTPUT_FOLDER_PATH_MAX_LENGTH } from "@tedix/api-contract/utils/os-output-limits";
import { osOutputs } from "../../tenant-store/outputs-schema";
import { outputFileNotRemoved } from "./os-outputs";
import type { TenantStoreDb } from "./tenant-store";

/** Distinct folder paths in use inside one workspace, sorted for display. */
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
				outputFileNotRemoved(),
				sql`${osOutputs.folderPath} is not null`,
			),
		)
		.orderBy(osOutputs.folderPath)
		.all()
		.flatMap((row) => (row.folderPath ? [row.folderPath] : []));
}

/**
 * `path` itself plus everything nested under it. A prefix comparison, not
 * `like`: `_` and `%` are legal in folder names and `like` ignores ASCII case.
 */
function folderPathOrDescendant(path: string) {
	return sql`(${osOutputs.folderPath} = ${path} or substr(${osOutputs.folderPath}, 1, length(${path}) + 1) = ${`${path}/`})`;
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
 * Delete a folder without deleting its files: everything it held returns to
 * the workspace root. Returns how many files came back.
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
				folderPathOrDescendant(path),
			),
		)
		.returning({ id: osOutputs.id })
		.all().length;
}
