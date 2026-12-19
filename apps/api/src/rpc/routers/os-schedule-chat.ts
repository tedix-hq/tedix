import { ORPCError } from "@orpc/server";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import type { PersonChatsRuntime } from "../../services/workspace-recent-chats";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { signedInActor } from "./os-schedule-actor";

type WorkspaceScope = { organizationId: string; workspaceId: string };
type ChatRuntime = Pick<PersonChatsRuntime, "listPersonChats"> & {
	listPersonSchedules(
		scope: WorkspaceScope,
		userId: string,
	): Promise<Array<{ id: string; text: string; nextRunAt: string }>>;
	cancelPersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		id: string,
	): Promise<{ removed: boolean }>;
};

function chatRuntime(context: BaseContext) {
	return context.env.WORKSPACE_RUNTIME as unknown as ChatRuntime;
}

/** Older guest reminders recorded only a hash of the caller and chat. */
export async function legacyGuestTargets(
	context: BaseContext,
	organizationId: string,
	userId: string,
) {
	const runtime = chatRuntime(context);
	if (!runtime) return [];
	const chats = await runtime.listPersonChats({ organizationId, userId }, 200);
	return Promise.all(
		chats.map(
			async (chat) =>
				`workspace-reminder:${await sha256Hex(JSON.stringify([userId, chat.workspaceId, chat.conversationId]))}`,
		),
	);
}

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
	const rows = await chatRuntime(context).listPersonSchedules(
		{ organizationId, workspaceId: workspace.id },
		userId,
	);
	return rows.map((row) => ({
		kind: "chat",
		id: row.id,
		workspaceId: workspace.id,
		name: row.text,
		source: workspace.name,
		enabled: true,
		cron: null,
		nextRunAt: row.nextRunAt,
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
	return chatRuntime(context).cancelPersonSchedule(
		{ organizationId, workspaceId: input.workspaceId },
		actor.userId,
		input.id,
	);
}
