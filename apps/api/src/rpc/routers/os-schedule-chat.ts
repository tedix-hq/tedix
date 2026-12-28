import { ORPCError } from "@orpc/server";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { signedInActor } from "./os-schedule-actor";
import { osWorkspaceDisplayName } from "@tedix/db/queries/os-workspaces/display-name";
import { requireWorkspaceRuntime } from "../../services/workspace-runtime";

async function canOpenChat(
	context: BaseContext,
	organizationId: string,
	workspaceId: string,
) {
	try {
		const { workspace } = await requireWorkspaceCollaboratorAccess(
			context,
			workspaceId,
			"app.chat",
		);
		return (
			workspace.organizationId === organizationId &&
			workspace.status === "active"
		);
	} catch (error) {
		if (
			error instanceof ORPCError &&
			["NOT_FOUND", "FORBIDDEN"].includes(error.code)
		)
			return false;
		throw error;
	}
}

export async function readChatSchedules(
	context: BaseContext,
	organizationId: string,
	workspace: { id: string; name: string },
	userId: string,
): Promise<OsScheduleRow[]> {
	if (!(await canOpenChat(context, organizationId, workspace.id))) return [];
	const rows = await requireWorkspaceRuntime(context.env).listPersonSchedules(
		{ organizationId, workspaceId: workspace.id },
		userId,
	);
	return rows.map((row) => ({
		kind: "chat",
		id: row.id,
		workspaceId: workspace.id,
		name: row.text,
		source: osWorkspaceDisplayName(workspace.name),
		enabled: !row.paused,
		cron: null,
		nextRunAt: row.paused ? null : row.nextRunAt,
		lastResult: row.lastResult,
		canManage: true,
	}));
}

export async function cancelChatSchedule(
	context: BaseContext,
	input: { workspaceId: string; id: string },
) {
	const organizationId = requireOrgId(context);
	const actor = await signedInActor(context, organizationId);
	if (
		!actor ||
		!(await canOpenChat(context, organizationId, input.workspaceId))
	)
		throw createError(ErrorCodes.NOT_FOUND, "Schedule not found");
	return requireWorkspaceRuntime(context.env).cancelPersonSchedule(
		{ organizationId, workspaceId: input.workspaceId },
		actor.userId,
		input.id,
	);
}
