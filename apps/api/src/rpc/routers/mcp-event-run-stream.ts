import { MACHINE_COMMAND_START } from "@tedix/api-contract/schemas/mcp-events";
import {
	MACHINE_COMMAND_NOT_FOUND,
	MACHINE_COMMAND_RECOVERY_INELIGIBLE,
	MACHINE_REQUEST_BUSY,
} from "@tedix/api-contract/schemas/workspace-machine";
import {
	getLatestFailedSkillRunPosition,
	listFailedSkillRunEvents,
} from "@tedix/db/queries/skill-runs/reports";
import { pollHomeRunFinished } from "../../services/home-run-finished";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { authenticatedOs, messagingReadOs } from "./mcp-event-authorization";
import { EMPTY_POSITION, readPage } from "./mcp-event-cursor";

const skillReadOs = authenticatedOs.use(AUTHZ.tedisRead);

export const pollMachineCommandEndedProcedure =
	messagingReadOs.pollMachineCommandEnded.handler(
		async ({ context, input }) => {
			const organizationId = requireOrgId(context, "Machine command events");
			const userId = context.user?.sub;
			if (
				!userId ||
				context.authType !== "user" ||
				context.tediId ||
				context.browserAgentSeat
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Workspace chat access is required",
				);
			const { after, ...origin } = input;
			const { useWorkspaceMachine } =
				await import("../../services/workspace-machine");
			const result = await useWorkspaceMachine(context.env, {
				...origin,
				organizationId,
				userId,
				op: "pollCommandEnded",
			});
			if (result.status !== "commandEvent") {
				const message =
					result.status === "refused"
						? result.message
						: MACHINE_COMMAND_NOT_FOUND;
				throw createError(
					message === MACHINE_COMMAND_NOT_FOUND
						? ErrorCodes.NOT_FOUND
						: message === MACHINE_COMMAND_RECOVERY_INELIGIBLE
							? ErrorCodes.CONFLICT
							: message === MACHINE_REQUEST_BUSY
								? ErrorCodes.SERVICE_UNAVAILABLE
								: ErrorCodes.FORBIDDEN,
					message,
				);
			}
			const event = result.terminal?.event;
			const position = event
				? { at: event.timestamp, id: event.eventId }
				: MACHINE_COMMAND_START;
			if (
				after &&
				(after.at || after.id) &&
				(after.id !== position.id || after.at !== position.at)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Invalid machine command cursor",
				);
			return {
				events: event && after !== null && !after.id ? [event] : [],
				after: position,
				hasMore: false as const,
			};
		},
	);

export const pollHomeRunFinishedProcedure = authenticatedOs.pollHomeRunFinished
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Each run requires canonical conversation-grant visibility",
			},
			"mcp:messaging.read",
		),
	)
	.handler(({ context, input }) =>
		pollHomeRunFinished(
			context,
			input,
			requireOrgId(context, "Home run events"),
		),
	);

export const pollFailedSkillRunsProcedure =
	skillReadOs.pollFailedSkillRuns.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context, "MCP events");
		if (input.after == null)
			return {
				events: [],
				after:
					(await getLatestFailedSkillRunPosition(context.db, organizationId)) ??
					EMPTY_POSITION,
				hasMore: false,
			};
		const after = input.after;
		const { page, last, hasMore } = await readPage(input.limit, (limit) =>
			listFailedSkillRunEvents(context.db, {
				organizationId,
				after,
				tediId: input.tediId,
				skillId: input.skillId,
				limit,
			}),
		);
		return {
			events: page.map((row) => ({
				// A restarted run fails under a new execution epoch: a new event.
				eventId: `evt_skillrun_${row.id}_${row.executionEpoch}`,
				timestamp: row.completedAt,
				data: {
					organization_id: organizationId,
					run_id: row.id,
					skill_id: row.skillId,
					tedi_id: row.tediId,
					work_item_id: row.workItemId ?? null,
					error_class: row.errorClass,
				},
			})),
			after: last ? { at: last.completedAt, id: last.id } : input.after,
			hasMore,
		};
	});
