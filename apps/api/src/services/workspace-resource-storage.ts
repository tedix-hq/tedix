import * as apps from "@tedix/db/queries/os-workspaces/install-app";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import type { DbQueryClient } from "@tedix/db/query-client";
import { announceOsWorkspaceChange } from "@tedix/db/queries/os-workspace-events";
import * as resources from "@tedix/db/queries/os-workspaces/resources";
import type {
	ResourceOperation,
	ResourceQuery,
	ResourceQueryResult,
} from "@tedix/db/queries/durable-sqlite/workspace-resource-rpc";
import type { OsWorkspaceScopeParams } from "@tedix/db/queries/os-workspaces/workspaces";
import { workspaceDocumentRuntime } from "./workspace-document-owner";

/** Reads, and `ensure`, whose callers write the shared copy themselves. */
const UNPROJECTED: readonly ResourceOperation[] = ["get", "find", "ensure"];

/**
 * Runs one resource operation in the workspace's own store, where the
 * functions in `durable-sqlite/workspace-resources` implement it. A write then
 * updates the shared copy that list screens read.
 */
export async function queryWorkspaceResource<K extends ResourceOperation>(
	db: DbQueryClient,
	operation: K,
	params: ResourceQuery<K>["params"],
): Promise<ResourceQueryResult<K>> {
	const row = await workspaceDocumentRuntime().outputQuery(
		{ organizationId: params.organizationId, workspaceId: params.workspaceId },
		{ op: "resources", query: { operation, params } as ResourceQuery },
	);
	if (row && !UNPROJECTED.includes(operation)) {
		await resources.projectOsWorkspaceResource(db, row);
		await announceOsWorkspaceChange(db, row.workspaceId, "files");
	}
	return row as ResourceQueryResult<K>;
}

/**
 * Saves an uploaded file's row in the workspace store, then its shared copy
 * for list screens. Once the store holds the file, a busy main database must
 * not fail the upload: the person would retry and save a second copy. The
 * shared copy is then left to `retryResourceProjection`.
 */
export async function confirmWorkspaceFileResource(
	db: DbQueryClient,
	resource: ResourceQuery<"ensure">["params"],
) {
	const row = await queryWorkspaceResource(db, "ensure", resource);
	if (!row) throw new Error("Workspace resource insert returned no row");
	return {
		pendingProjection: (await projectResource(db, row)) ? undefined : row,
	};
}

type ResourceRow = Parameters<typeof resources.projectOsWorkspaceResource>[1];

/**
 * Writes the shared copy and tells open screens, which list files from it;
 * false when the main database refused it.
 */
async function projectResource(db: DbQueryClient, row: ResourceRow) {
	try {
		await resources.projectOsWorkspaceResource(db, row);
		await announceOsWorkspaceChange(db, row.workspaceId, "files");
		return true;
	} catch (error) {
		console.warn("workspace_resource_projection_pending", {
			resourceId: row.id,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

/** Retries a shared copy the main database refused, after the response. */
export async function retryResourceProjection(
	db: DbQueryClient,
	row: ResourceRow,
) {
	for (const delayMs of [2_000, 8_000]) {
		await new Promise((resolve) => setTimeout(resolve, delayMs));
		if (await projectResource(db, row)) return;
	}
}

/** Repairs a missing shared copy when the same upload is confirmed again. */
export async function ensureResourceProjection(
	db: DbQueryClient,
	row: ResourceRow,
) {
	const projected = await resources
		.getOsWorkspaceResourceCopy(db, {
			organizationId: row.organizationId,
			workspaceId: row.workspaceId,
			resourceId: row.id,
		})
		.catch(() => null);
	if (!projected) await projectResource(db, row);
}

export async function findWorkspaceOutputResource(
	db: DbQueryClient,
	scope: OsWorkspaceScopeParams & { outputId: string },
) {
	return queryWorkspaceResource(db, "find", {
		...scope,
		providerId: "tedix",
		resourceType: "output",
		providerResourceId: scope.outputId,
	});
}

export async function installWorkspaceApp(
	db: DbQueryClient,
	params: Parameters<typeof apps.installWorkspaceApp>[1],
) {
	const scope = {
		organizationId: params.gadget.organizationId,
		workspaceId: params.gadget.workspaceId,
	};
	if (params.resource) {
		await workspaceDocumentRuntime().outputQuery(scope, {
			op: "resources",
			query: { operation: "ensure", params: params.resource },
		});
	}
	return apps.installWorkspaceApp(db, params);
}

export async function linkWorkspaceOutputEditor(
	db: DbQueryClient,
	params: {
		organizationId: string;
		workspaceId: string;
		resourceId: string;
		outputId: string;
		expectedSlot: string;
		expectedGadgetRevisionId: string;
		gadgetId: string;
		kind: string;
		now: string;
	},
) {
	const gadget = await getOsGadget(db, {
		organizationId: params.organizationId,
		gadgetId: params.gadgetId,
	});
	if (
		!gadget ||
		gadget.workspaceId !== params.workspaceId ||
		gadget.currentRevisionId !== params.expectedGadgetRevisionId ||
		gadget.status !== "active"
	)
		return undefined;
	const resource = await queryWorkspaceResource(db, "get", params);
	if (
		!resource ||
		resource.providerId !== "tedix" ||
		resource.resourceType !== "output" ||
		resource.providerResourceId !== params.outputId ||
		resource.slot !== params.expectedSlot ||
		resource.connectionScope !== "tenant" ||
		resource.status !== "active"
	)
		return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(resource.metadata);
	} catch {
		// Unreadable metadata has no fields to preserve.
	}
	const metadata =
		parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed
			: {};
	const row = await queryWorkspaceResource(db, "metadata", {
		...params,
		metadata: JSON.stringify({
			...metadata,
			gadgetId: params.gadgetId,
			kind: params.kind,
		}),
		expectedUpdatedAt: resource.updatedAt,
	});
	return row ? { id: row.id } : undefined;
}
