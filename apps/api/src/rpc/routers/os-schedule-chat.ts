import { ORPCError } from "@orpc/server";
import { NOMINAL_TURN_CREDITS } from "@tedix/api-contract/schemas/billing-credits";
import type {
	NewChatSchedule,
	OsChatSchedule,
	OsChatScheduleChange,
	OsChatScheduleCost,
	OsScheduleRow,
	PersonChatSchedule,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { requireOrgId } from "../org-scope";
import { callerReceivesBillingFigures } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	RECENT_SCHEDULE_RUNS,
	type ScheduleUsageSource,
} from "./os-schedule-usage";
import { signedInActor } from "./os-schedule-actor";
import { osWorkspaceDisplayName } from "@tedix/db/queries/os-workspaces/display-name";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import { requireWorkspaceRuntime } from "../../services/workspace-runtime";
import { DEMO_SENDING_OFF_MESSAGE } from "@tedix/api-contract/utils/demo-sending-gate";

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

async function chatScheduleDetails(
	context: BaseContext,
	organizationId: string,
	userId: string,
	rows: PersonChatSchedule[],
) {
	const tedis = await listTediDisplayNamesByIds(context.db, {
		organizationId,
		visibleToUserId: userId,
		ids: rows.flatMap(({ creator }) =>
			creator?.kind === "agent" && creator.tediId ? [creator.tediId] : [],
		),
	});
	const names = new Map(
		tedis.map(({ id, displayName, name }) => [id, displayName || name]),
	);
	return ({ creator, conversationTitle }: PersonChatSchedule) => ({
		createdBy:
			creator?.kind === "person"
				? "You"
				: creator?.kind === "agent"
					? creator.tediId
						? (names.get(creator.tediId) ?? null)
						: "Workspace agent"
					: null,
		conversationTitle: conversationTitle ?? null,
	});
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
	const detailsFor = await chatScheduleDetails(
		context,
		organizationId,
		userId,
		rows,
	);
	return rows.map((row) => {
		const item: OsScheduleRow = {
			kind: "chat",
			id: row.id,
			workspaceId: workspace.id,
			conversationId: row.conversationId,
			chatDetails: detailsFor(row),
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
	const rows = (
		await requireWorkspaceRuntime(context.env).listPersonSchedules(
			scope,
			userId,
			input.conversationId,
		)
	).filter((row) => row.conversationId === input.conversationId);
	const detailsFor = await chatScheduleDetails(
		context,
		scope.organizationId,
		userId,
		rows,
	);
	return {
		items: rows.map((row) => ({
			id: row.id,
			chatDetails: detailsFor(row),
			kind: row.kind,
			text: row.text,
			repeatMinutes: row.repeatMinutes,
			calendarRepeat: row.calendarRepeat,
			timeZone: row.timeZone,
			scheduledAt: row.nextRunAt,
			nextRunAt: row.paused ? null : row.nextRunAt,
			paused: row.paused,
			notifyOnlyOnChange: row.notifyOnlyOnChange,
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
	const runtime = requireWorkspaceRuntime(context.env);
	if (
		(context.env as CloudflareEnv & { TEDIX_DEMO_SENDING_OFF?: string })
			.TEDIX_DEMO_SENDING_OFF === "true"
	) {
		// A schedule's kind is immutable. Never admit a task that can invoke a model.
		const schedules = await runtime.listPersonSchedules(scope, userId);
		if (
			!schedules.some(({ id, kind }) => id === input.id && kind === "reminder")
		)
			throw createError(ErrorCodes.FORBIDDEN, DEMO_SENDING_OFF_MESSAGE);
	}
	return runtime.changePersonSchedule(scope, userId, input.id, input.change);
}

export async function previewChatScheduleCost(
	context: BaseContext,
	{
		workspaceId,
		conversationId,
	}: { workspaceId: string; conversationId: string },
): Promise<OsChatScheduleCost> {
	const { scope, userId } = await chatScheduleOwner(context, workspaceId);
	const route = await requireWorkspaceRuntime(
		context.env,
	).previewChatScheduleCost(scope, userId, conversationId);
	if (!route) throw createError(ErrorCodes.NOT_FOUND, "Chat not found");
	return {
		route,
		...(route === "tedix_credits" && callerReceivesBillingFigures(context)
			? { creditsPerRun: NOMINAL_TURN_CREDITS }
			: {}),
	};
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
