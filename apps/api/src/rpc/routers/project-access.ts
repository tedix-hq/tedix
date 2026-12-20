import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import type { Project } from "@tedix/db/schema/projects";
import { requireOrgIdOrInput } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export async function assertProjectAccess(
	context: BaseContext,
	projectId: string,
): Promise<Project> {
	const project = await getProjectByIdForOrganization(
		context.db,
		requireOrgIdOrInput(context),
		projectId,
	);
	if (!project) {
		throw createError(ErrorCodes.NOT_FOUND, "Project not found");
	}
	return project;
}
