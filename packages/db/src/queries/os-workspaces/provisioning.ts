import { and, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DbQueryClient } from "../../query-client";
import type {
	osOutputs,
	osOutputRevisions,
} from "../../tenant-store/outputs-schema";
import { skillSchedules } from "../../schema-pg/tables/skills";
import {
	projects,
	workCaseItems,
	workCases,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";
import {
	osWorkspaceProjects,
	osWorkspaceResources,
} from "../../schema-pg/tables/workspaces";

export interface BlueprintProvisioningRows {
	projects: (typeof projects.$inferInsert)[];
	epics: (typeof workCases.$inferInsert)[];
	items: (typeof workItems.$inferInsert)[];
	relations: (typeof workItemRelations.$inferInsert)[];
	epicItems: (typeof workCaseItems.$inferInsert)[];
	outputs: (typeof osOutputs.$inferInsert)[];
	outputRevisions: (typeof osOutputRevisions.$inferInsert)[];
	projectLinks: (typeof osWorkspaceProjects.$inferInsert)[];
	schedules: (typeof skillSchedules.$inferInsert)[];
}

/** Every table's set inserts are constructed before submitting the owning batch. */
export function buildBlueprintProvisioningStatements(
	db: DbQueryClient,
	rows: BlueprintProvisioningRows,
): BatchItem<"sqlite">[] {
	if (rows.outputs.length || rows.outputRevisions.length)
		throw new Error(
			"Blueprint document writes require the workspace object service",
		);
	return [
		...(rows.projects.length
			? [db.insert(projects).values(rows.projects)]
			: []),
		...(rows.projectLinks.length
			? [db.insert(osWorkspaceProjects).values(rows.projectLinks)]
			: []),
		...(rows.epics.length ? [db.insert(workCases).values(rows.epics)] : []),
		...(rows.items.length ? [db.insert(workItems).values(rows.items)] : []),
		...(rows.relations.length
			? [db.insert(workItemRelations).values(rows.relations)]
			: []),
		...(rows.epicItems.length
			? [db.insert(workCaseItems).values(rows.epicItems)]
			: []),
		...(rows.schedules.length
			? [db.insert(skillSchedules).values(rows.schedules)]
			: []),
	];
}

export async function getBlueprintApplyReceipt(
	db: DbQueryClient,
	organizationId: string,
	workspaceId: string,
) {
	const [row] = await db
		.select({ metadata: osWorkspaceResources.metadata })
		.from(osWorkspaceResources)
		.where(
			and(
				eq(osWorkspaceResources.organizationId, organizationId),
				eq(osWorkspaceResources.workspaceId, workspaceId),
				eq(osWorkspaceResources.slot, "blueprint-apply-receipt"),
			),
		)
		.limit(1);
	return row?.metadata;
}
