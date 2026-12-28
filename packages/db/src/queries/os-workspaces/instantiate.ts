import { osGadgetHasWorkNavigation } from "./gadget-navigation";
import { and, eq } from "drizzle-orm";
import { assertOsGadgetManifestRenders } from "./gadget-manifest-guard";
import { osGadgetHasRuntimeTriggers } from "./gadget-triggers";
import { getOsWorkspace } from "./workspaces";
import { recordWorkRelationEdges } from "../decision-graph-writers/work-relations";
import {
	buildBlueprintProvisioningStatements,
	type BlueprintProvisioningRows,
} from "./provisioning";
import type { BatchItem } from "drizzle-orm/batch";
import type { DbQueryClient } from "../../query-client";
import { isUniqueConstraintError } from "../../utils/unique-constraint";
import {
	buildEnsureOsGadgetCodeBlobStatement,
	splitOsGadgetCodeRow,
} from "./gadget-code";
import {
	osBlueprintRevisions,
	osBlueprints,
	osGadgetCode,
	osGadgetRevisions,
	osGadgets,
} from "../../schema-pg/tables/os-apps";
import {
	osWorkspaceResources,
	osWorkspaces,
} from "../../schema-pg/tables/workspaces";
import type {
	NewOsBlueprintRevisionRow,
	NewOsBlueprintRow,
	OsBlueprintRevisionRow,
	OsBlueprintRow,
} from "../../schema/os-blueprints";
import type {
	NewOsGadgetRevisionRow,
	NewOsGadgetRow,
	OsGadgetRevisionRow,
	OsGadgetRow,
} from "../../schema/os-gadgets";
import type {
	NewOsWorkspaceRow,
	NewOsWorkspaceResourceRow,
	OsWorkspaceRow,
	OsWorkspaceResourceRow,
} from "../../schema/os-workspaces";
import type {
	osOutputs,
	osOutputRevisions,
} from "../../tenant-store/outputs-schema";

/**
 * A gallery import's blueprint copy, materialized in the SAME batch as the
 * workspace it instantiates. Copying first and materializing second used to be
 * two independent batches, so a lost workspace-name race left the copied
 * blueprint committed in the caller's organization with no workspace.
 */
export interface InstantiateOsBlueprintCopyParams {
	/** New blueprint row with `currentRevisionId` preset to the revision's id. */
	blueprint: NewOsBlueprintRow;
	/** Revision-1 row whose id matches the preset pointer. */
	revision: NewOsBlueprintRevisionRow;
}

export interface InstantiateOsBlueprintParams {
	/** Optional blueprint copy to create in the same transaction (gallery import). */
	blueprintCopy?: InstantiateOsBlueprintCopyParams;
	workspace: NewOsWorkspaceRow;
	/** Gadget rows with `currentRevisionId` preset to the matching revision id. */
	gadgets: NewOsGadgetRow[];
	/** Revision-1 rows, one per gadget, ids matching the preset pointers. */
	revisions: NewOsGadgetRevisionRow[];
	resources?: NewOsWorkspaceResourceRow[];
	outputs?: (typeof osOutputs.$inferInsert)[];
	outputRevisions?: (typeof osOutputRevisions.$inferInsert)[];
	code?: (typeof osGadgetCode.$inferInsert)[];
	provisioning?: BlueprintProvisioningRows;
}

export interface InstantiateOsBlueprintResult {
	/** The copied blueprint and its revision-1 row; undefined unless `blueprintCopy` was given. */
	blueprintCopy?: {
		blueprint: OsBlueprintRow;
		revision: OsBlueprintRevisionRow;
	};
	workspace: OsWorkspaceRow;
	gadgets: OsGadgetRow[];
	revisions: OsGadgetRevisionRow[];
	resources: OsWorkspaceResourceRow[];
}

/** Retain a retryable directory without publishing a successful apply receipt. */
export async function prepareOsBlueprintWorkspace(
	db: DbQueryClient,
	input: NewOsWorkspaceRow,
) {
	let conflict: unknown;
	try {
		await db
			.insert(osWorkspaces)
			.values(input)
			.onConflictDoNothing({ target: osWorkspaces.id });
	} catch (error) {
		// A concurrent identical insert can hit another unique index first.
		if (!isUniqueConstraintError(error)) throw error;
		conflict = error;
	}
	const existing = await getOsWorkspace(db, {
		organizationId: input.organizationId,
		workspaceId: input.id,
	});
	if (existing) {
		for (const key of [
			"name",
			"createdByKind",
			"createdById",
			"sourceBlueprintId",
			"sourceBlueprintRevisionId",
			"sourceBlueprintRevisionNumber",
			"visibility",
			"ownerUserId",
		] as const) {
			const expected = input[key] ?? (key === "visibility" ? "org" : null);
			if (existing[key] !== expected)
				throw new Error(
					"Blueprint workspace destination conflicts with its preparation",
				);
		}
		return existing;
	}
	throw conflict ?? new Error("Blueprint workspace directory is missing");
}

/**
 * Materialize a blueprint revision as a workspace with its gadgets and their
 * first revisions — optionally together with the blueprint copy a gallery
 * import creates — atomically.
 *
 * All ids are caller-generated fresh UUIDs, so unlike the append path there is
 * no CAS to guard: gadget rows are inserted with `current_revision_id` already
 * pointing at their revision-1 row, and a copied blueprint row with its pointer
 * already on its revision-1 row. The whole materialization is one
 * `db.batch()`, which is one transaction, so a lost unique-name race on EITHER the blueprint name or the workspace name fails the
 * batch and leaves nothing behind — no orphan blueprint, no partial gadgets.
 * The caller maps the violation to CONFLICT. A prepared directory is retained
 * across failed object writes; provisioning and its receipt still commit together.
 */
export async function instantiateOsBlueprint(
	db: DbQueryClient,
	params: InstantiateOsBlueprintParams,
	preparedWorkspace?: OsWorkspaceRow,
): Promise<InstantiateOsBlueprintResult> {
	if (params.outputs?.length || params.outputRevisions?.length)
		throw new Error(
			"Blueprint document writes require the workspace object service",
		);
	for (const revision of params.revisions)
		assertOsGadgetManifestRenders(revision.manifest);
	const revisionsById = new Map(
		params.revisions.map((revision) => [revision.id, revision]),
	);
	const gadgetRows = params.gadgets.map((gadget) => ({
		...gadget,
		hasRuntimeTriggers: osGadgetHasRuntimeTriggers(
			revisionsById.get(gadget.currentRevisionId ?? "")?.manifest ?? "{}",
		),
		hasWorkNavigation: osGadgetHasWorkNavigation(
			revisionsById.get(gadget.currentRevisionId ?? "")?.manifest ?? "{}",
		),
	}));
	const resourceRows = params.resources ?? [];
	// An insert refuses an empty list, so each table takes zero or one statement.
	const resourceWidth = resourceRows.length ? 1 : 0;
	const gadgetWidth = gadgetRows.length ? 1 : 0;
	const revisionWidth = params.revisions.length ? 1 : 0;
	const copy = params.blueprintCopy;
	// Apps that share the same files share one blob; each keeps its own pointer.
	const code = await Promise.all((params.code ?? []).map(splitOsGadgetCodeRow));
	const blobs = new Map(
		code.map(({ blob }) => [`${blob.organizationId}:${blob.sha256}`, blob]),
	);
	const statements = [
		...(copy
			? [
					db.insert(osBlueprints).values(copy.blueprint).returning(),
					db.insert(osBlueprintRevisions).values(copy.revision).returning(),
				]
			: []),
		preparedWorkspace
			? db
					.select()
					.from(osWorkspaces)
					.where(
						and(
							eq(osWorkspaces.id, params.workspace.id),
							eq(osWorkspaces.organizationId, params.workspace.organizationId),
						),
					)
			: db.insert(osWorkspaces).values(params.workspace).returning(),
		...(resourceWidth
			? [db.insert(osWorkspaceResources).values(resourceRows).returning()]
			: []),
		...(gadgetWidth
			? [db.insert(osGadgets).values(gadgetRows).returning()]
			: []),
		...(revisionWidth
			? [db.insert(osGadgetRevisions).values(params.revisions).returning()]
			: []),
		...[...blobs.values()].map((blob) =>
			buildEnsureOsGadgetCodeBlobStatement(db, blob),
		),
		...code.map((row) => db.insert(osGadgetCode).values(row.code)),
		...(params.provisioning
			? buildBlueprintProvisioningStatements(db, params.provisioning)
			: []),
	] as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];
	const results = (await db.batch(statements)) as unknown[][];

	const copyWidth = copy ? 2 : 0;
	const workspace = (results[copyWidth] as OsWorkspaceRow[])[0];
	if (!workspace) {
		throw new Error("OS blueprint instantiation returned no workspace row");
	}
	const resourceStart = copyWidth + 1;
	const gadgetStart = resourceStart + resourceWidth;
	const revisionStart = gadgetStart + gadgetWidth;
	const resources = (
		resourceWidth ? results[resourceStart] : []
	) as OsWorkspaceResourceRow[];
	const gadgets = (gadgetWidth ? results[gadgetStart] : []) as OsGadgetRow[];
	const revisions = (
		revisionWidth ? results[revisionStart] : []
	) as OsGadgetRevisionRow[];
	let blueprintCopy: InstantiateOsBlueprintResult["blueprintCopy"];
	if (copy) {
		const blueprintRow = (results[0] as OsBlueprintRow[])[0];
		const revisionRow = (results[1] as OsBlueprintRevisionRow[])[0];
		if (!blueprintRow || !revisionRow) {
			throw new Error("OS blueprint copy returned no row");
		}
		blueprintCopy = { blueprint: blueprintRow, revision: revisionRow };
	}
	if (params.provisioning)
		await recordWorkRelationEdges(
			db,
			workspace.organizationId,
			params.provisioning.relations,
		);
	return { blueprintCopy, workspace, resources, gadgets, revisions };
}
