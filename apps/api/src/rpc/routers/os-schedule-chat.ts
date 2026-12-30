import { ORPCError } from "@orpc/server";
import type {
	NewChatSchedule,
	OsChatSchedule,
	OsChatScheduleChange,
	OsScheduleRow,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	RECENT_SCHEDULE_RUNS,
	type ScheduleUsageSource,
} from "./os-schedule-usage";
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
	usageSources?: Map<OsScheduleRow, ScheduleUsageSource>,
): Promise<OsScheduleRow[]> {
	if (!(await canOpenChat(context, organizationId, workspace.id))) return [];
	const rows = await requireWorkspaceRuntime(context.env).listPersonSchedules(
		{ organizationId, workspaceId: workspace.id },
		userId,
		undefined,
		usageSources ? RECENT_SCHEDULE_RUNS : undefined,
	);
	return rows.map((row) => {
		const item: OsScheduleRow = {
			kind: "chat",
			id: row.id,
			workspaceId: workspace.id,
			conversationId: row.conversationId,
			name: row.text,
			source: osWorkspaceDisplayName(workspace.name),
			enabled: !row.paused,
			cron: null,
			repeatMinutes: row.repeatMinutes,
			calendarRepeat: row.calendarRepeat,
			timeZone: row.timeZone ?? undefined,
			scheduledAt: row.nextRunAt,
			nextRunAt: row.paused ? null : row.nextRunAt,
			lastResult: row.lastResult,
			canManage: true,
		};
		const recent = row.pastRuns?.map(({ turnId, startedAt }) => ({
			id: turnId,
			at: startedAt,
		}));
		usageSources?.set(item, {
			personId: userId,
			runs: recent?.length
				? recent
				: row.lastResult?.at
					? [{ at: row.lastResult.at }]
					: [],
		});
		return item;
	});
}

/** The signed-in person's schedules in a chat they can still open. */
async function chatScheduleOwner(context: BaseContext, workspaceId: string) {
	const organizationId = requireOrgId(context);
	const actor = await signedInActor(context, organizationId);
	if (!actor || !(await canOpenChat(context, organizationId, workspaceId)))
		throw createError(ErrorCodes.NOT_FOUND, "Schedule not found");
	return { scope: { organizationId, workspaceId }, userId: actor.userId };
}

export async function listChatSchedules(
	context: BaseContext,
	input: { workspaceId: string; conversationId: string },
): Promise<{ items: OsChatSchedule[] }> {
	const { scope, userId } = await chatScheduleOwner(context, input.workspaceId);
	const rows = await requireWorkspaceRuntime(context.env).listPersonSchedules(
		scope,
		userId,
		input.conversationId,
	);
	return {
		items: rows
			.filter((row) => row.conversationId === input.conversationId)
			.map((row) => ({
				id: row.id,
				kind: row.kind,
				text: row.text,
				repeatMinutes: row.repeatMinutes,
				calendarRepeat: row.calendarRepeat,
				timeZone: row.timeZone,
				scheduledAt: row.nextRunAt,
				nextRunAt: row.paused ? null : row.nextRunAt,
				paused: row.paused,
				lastResult: row.lastResult,
				pastRuns: row.pastRuns,
			})),
	};
}

export async function updateChatSchedule(
	context: BaseContext,
	input: { workspaceId: string; id: string; change: OsChatScheduleChange },
) {
	const { scope, userId } = await chatScheduleOwner(context, input.workspaceId);
	return requireWorkspaceRuntime(context.env).changePersonSchedule(
		scope,
		userId,
		input.id,
		input.change,
	);
}

export async function createChatSchedule(
	context: BaseContext,
	{ workspaceId, ...input }: NewChatSchedule & { workspaceId: string },
) {
	const { scope, userId } = await chatScheduleOwner(context, workspaceId);
	const result = await requireWorkspaceRuntime(
		context.env,
	).createPersonSchedule(scope, userId, input);
	if (result.status !== "created")
		throw createError(
			result.status === "forbidden"
				? ErrorCodes.FORBIDDEN
				: ErrorCodes.BAD_REQUEST,
			result.message,
		);
	return result.schedule;
}

export async function cancelChatSchedule(
	context: BaseContext,
	input: { workspaceId: string; id: string },
) {
	const { scope, userId } = await chatScheduleOwner(context, input.workspaceId);
	return requireWorkspaceRuntime(context.env).cancelPersonSchedule(
		scope,
		userId,
		input.id,
	);
}
