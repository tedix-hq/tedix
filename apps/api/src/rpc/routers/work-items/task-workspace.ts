import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { resolveOsWorkspacePrincipal } from "../../../services/os-workspace-visibility";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";

/** Changing tasks in a workspace takes build access there. */
export async function requireTaskWorkspace(
	context: BaseContext,
	orgId: string,
	workspaceId: string,
	action = "Adding tasks",
): Promise<void> {
	const principal = await resolveOsWorkspacePrincipal(context);
	const role =
		principal &&
		(await readWorkspaceRuntimeRole(
			context.db,
			{ organizationId: orgId, workspaceId },
			principal,
		));
	if (!role) throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
	if (role !== "build")
		throw createError(ErrorCodes.FORBIDDEN, `${action} requires build access`);
}
