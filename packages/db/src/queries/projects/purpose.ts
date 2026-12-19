import { and, eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import type { Project } from "../../schema/projects";
import { workItems as schemaWorkItems } from "../../schema/work-items";

/** Purpose-bearing projects cannot silently invalidate already-linked work. */
export class ProjectPurposeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectPurposeError";
	}
}

/** Validate an objective change and report whether it assigns the first objective. */
export async function validateProjectPurposeChange(
	db: DbQueryClient,
	existing: Pick<Project, "orgId" | "id" | "objectiveId">,
	objectiveId: string | null | undefined,
): Promise<boolean> {
	const { orgId, id } = existing;
	const objectiveChanges =
		objectiveId !== undefined && objectiveId !== existing.objectiveId;
	// A project's first objective classifies its Work; only re-purposing is locked.
	const firstObjective =
		objectiveChanges &&
		existing.objectiveId === null &&
		typeof objectiveId === "string";
	if (objectiveChanges && !firstObjective) {
		const workItems = coreTable(db, schemaWorkItems);
		const linked = await db
			.select({ id: workItems.id })
			.from(workItems)
			.where(and(eq(workItems.orgId, orgId), eq(workItems.projectId, id)))
			.limit(1);
		if (linked[0]) {
			throw new ProjectPurposeError(
				"PROJECT_PURPOSE_CONFLICT: objective context is immutable after Work Items link to the project",
			);
		}
	}
	return firstObjective;
}
