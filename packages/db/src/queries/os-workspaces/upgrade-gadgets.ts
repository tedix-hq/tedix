import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { coreTable } from "../../core-store/client";
import { booleanValue } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type OsGadgetRevisionRow,
	type OsGadgetRow,
	osGadgetRevisions as d1OsGadgetRevisions,
	osGadgets as d1OsGadgets,
} from "../../schema/os-gadgets";
import { osWorkspaces as d1OsWorkspaces } from "../../schema/os-workspaces";
import { assertOsGadgetManifestRenders } from "./gadget-manifest-guard";
import { osGadgetHasWorkNavigation } from "./gadget-navigation";
import { osGadgetHasRuntimeTriggers } from "./gadget-triggers";
import type { ApplyOsBlueprintUpgradeParams } from "./upgrade";

export function buildBlueprintUpgradeGadgetStatements(
	db: DbQueryClient,
	params: ApplyOsBlueprintUpgradeParams,
) {
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	const osGadgets = coreTable(db, d1OsGadgets);
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	// Gadget writes and the final workspace update share this old-pin predicate.
	const pinnedWorkspace = and(
		eq(osWorkspaces.id, params.workspaceId),
		eq(osWorkspaces.organizationId, params.organizationId),
		eq(osWorkspaces.sourceBlueprintRevisionId, params.expectedRevisionId),
	);
	const stillPinned = sql`exists (select 1 from ${osWorkspaces} where ${pinnedWorkspace})`;
	for (const { revision } of params.added)
		assertOsGadgetManifestRenders(revision.manifest);
	for (const sync of params.synced)
		if (sync.append) assertOsGadgetManifestRenders(sync.append.manifest);

	const statements: BatchItem<"sqlite">[] = [];
	for (const insert of params.added) {
		const { gadget, revision } = insert;
		statements.push(
			db
				.insert(osGadgets)
				.select(
					db
						.select({
							id: sql<string>`${gadget.id}`.as("id"),
							organizationId: sql<string>`${gadget.organizationId}`.as(
								"organization_id",
							),
							workspaceId: sql<string>`${gadget.workspaceId}`.as(
								"workspace_id",
							),
							name: sql<string>`${gadget.name}`.as("name"),
							description: sql<string | null>`${gadget.description ?? null}`.as(
								"description",
							),
							status: sql<
								OsGadgetRow["status"]
							>`${gadget.status ?? "active"}`.as("status"),
							currentRevisionId: sql<
								string | null
							>`${gadget.currentRevisionId ?? null}`.as("current_revision_id"),
							hasWorkNavigation: booleanValue(
								db,
								osGadgetHasWorkNavigation(revision.manifest),
							).as("has_work_navigation"),
							hasRuntimeTriggers: booleanValue(
								db,
								osGadgetHasRuntimeTriggers(revision.manifest),
							).as("has_runtime_triggers"),
							sourceBlueprintRevisionId: sql<
								string | null
							>`${gadget.sourceBlueprintRevisionId ?? null}`.as(
								"source_blueprint_revision_id",
							),
							createdByKind: sql<
								OsGadgetRow["createdByKind"]
							>`${gadget.createdByKind}`.as("created_by_kind"),
							createdById: sql<string>`${gadget.createdById}`.as(
								"created_by_id",
							),
							createdAt: sql<string>`${gadget.createdAt ?? params.now}`.as(
								"created_at",
							),
							updatedAt: sql<string>`${gadget.updatedAt ?? params.now}`.as(
								"updated_at",
							),
						})
						.from(osWorkspaces)
						.where(pinnedWorkspace),
				)
				.returning() as unknown as BatchItem<"sqlite">,
		);
		statements.push(
			db
				.insert(osGadgetRevisions)
				.select(
					db
						.select({
							id: sql<string>`${revision.id}`.as("id"),
							organizationId: sql<string>`${revision.organizationId}`.as(
								"organization_id",
							),
							gadgetId: sql<string>`${revision.gadgetId}`.as("gadget_id"),
							revision: sql<number>`${revision.revision}`.as("revision"),
							manifest: sql<string>`${revision.manifest}`.as("manifest"),
							sourceArtifactRef: sql<
								string | null
							>`${revision.sourceArtifactRef ?? null}`.as(
								"source_artifact_ref",
							),
							createdByKind: sql<
								OsGadgetRevisionRow["createdByKind"]
							>`${revision.createdByKind}`.as("created_by_kind"),
							createdById: sql<string>`${revision.createdById}`.as(
								"created_by_id",
							),
							createdAt: sql<string>`${revision.createdAt ?? params.now}`.as(
								"created_at",
							),
						})
						.from(osWorkspaces)
						.where(pinnedWorkspace),
				)
				.returning() as unknown as BatchItem<"sqlite">,
		);
	}

	// Index of the first statement of each sync entry, so the appended revision
	// rows can be read back out of the batch results positionally.
	const syncOffsets: number[] = [];
	for (const sync of params.synced) {
		syncOffsets.push(statements.length);
		if (sync.append) {
			// max+1 is computed inside the statement, so an unrelated concurrent
			// gadget revision cannot collide with the appended counter.
			const nextRevision = sql<number>`coalesce((select max(${osGadgetRevisions.revision}) from ${osGadgetRevisions} where ${osGadgetRevisions.gadgetId} = ${sync.gadgetId}), 0) + 1`;
			const append = sync.append;
			statements.push(
				db
					.insert(osGadgetRevisions)
					.select(
						db
							.select({
								id: sql<string>`${append.revisionId}`.as("id"),
								organizationId: sql<string>`${params.organizationId}`.as(
									"organization_id",
								),
								gadgetId: sql<string>`${sync.gadgetId}`.as("gadget_id"),
								revision: nextRevision.as("revision"),
								manifest: sql<string>`${append.manifest}`.as("manifest"),
								sourceArtifactRef: sql<string | null>`null`.as(
									"source_artifact_ref",
								),
								createdByKind: sql<
									OsGadgetRevisionRow["createdByKind"]
								>`${append.createdByKind}`.as("created_by_kind"),
								createdById: sql<string>`${append.createdById}`.as(
									"created_by_id",
								),
								createdAt: sql<string>`${params.now}`.as("created_at"),
							})
							.from(osWorkspaces)
							.where(pinnedWorkspace),
					)
					.returning() as unknown as BatchItem<"sqlite">,
			);
		}
		// The gadget the candidate declares is (re)activated and restamped with the
		// declaring revision, whether or not its manifest moved.
		statements.push(
			db
				.update(osGadgets)
				.set({
					...(sync.append
						? {
								currentRevisionId: sync.append.revisionId,
								hasRuntimeTriggers: osGadgetHasRuntimeTriggers(
									sync.append.manifest,
								),
								hasWorkNavigation: osGadgetHasWorkNavigation(
									sync.append.manifest,
								),
							}
						: {}),
					sourceBlueprintRevisionId: params.nextRevisionId,
					status: "active",
					updatedAt: params.now,
				})
				.where(
					and(
						eq(osGadgets.id, sync.gadgetId),
						eq(osGadgets.organizationId, params.organizationId),
						eq(osGadgets.workspaceId, params.workspaceId),
						stillPinned,
					),
				) as unknown as BatchItem<"sqlite">,
		);
	}

	for (const gadgetId of params.archivedGadgetIds) {
		statements.push(
			db
				.update(osGadgets)
				.set({ status: "archived", updatedAt: params.now })
				.where(
					and(
						eq(osGadgets.id, gadgetId),
						eq(osGadgets.organizationId, params.organizationId),
						eq(osGadgets.workspaceId, params.workspaceId),
						stillPinned,
					),
				) as unknown as BatchItem<"sqlite">,
		);
	}

	return { pinnedWorkspace, statements, syncOffsets };
}
