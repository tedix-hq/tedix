import type {
	CreateOsTediScheduleInputSchema,
	OsScheduleRow,
	OsTediScheduleAction,
	OsTediScheduleResultSchema,
	UpdateOsTediScheduleInputSchema,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { listLatestNamedTediCronResults } from "@tedix/db/queries/flywheel/cron-executions";
import {
	listProviderEventSubscriptions,
	listSentProviderEventDeliveries,
} from "@tedix/db/queries/provider-events";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { Tedi } from "@tedix/db/schema/tedis";
import type * as z from "zod";
import {
	checkInDeliveryId,
	hasWakeOnceCheckIn,
} from "../../services/provider-events/check-in";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { userHoldsPermission } from "../orpc-authorization";
import {
	ownsTedi,
	type ScheduleActor,
	signedInActor,
} from "./os-schedule-actor";
import {
	RECENT_SCHEDULE_RUNS,
	type ScheduleUsageSource,
} from "./os-schedule-usage";
import { projectTediSchedule } from "./os-schedule-projection";
import { agentAdminFetch } from "./tedis/runtime-admin";

const RUNTIME_TIMEOUT_MS = 5_000;

const EVENT_NAMES: Record<string, string> = {
	github_webhook: "New pull request",
	gmail_inbox: "New email",
	slack_channel: "New channel message",
	mcp_events: "App event",
};

/** Provider event triggers of one tedi, including completed check-in wakes. */
async function readTediEventTriggers(
	context: BaseContext,
	tedi: Tedi,
	actor: ScheduleActor | null,
	usageSources?: Map<OsScheduleRow, ScheduleUsageSource>,
): Promise<OsScheduleRow[]> {
	if (!ownsTedi(actor, tedi) && context.tediId !== tedi.id) return [];
	const rows = await listProviderEventSubscriptions(
		context.db,
		tedi.organizationId,
		{ tediId: tedi.id },
	);
	const deliveryIds = await Promise.all(
		rows.filter(hasWakeOnceCheckIn).map(checkInDeliveryId),
	);
	const wakes = await listSentProviderEventDeliveries(
		context.db,
		tedi.organizationId,
		deliveryIds,
	);
	const sentAtByTrigger = new Map(
		wakes.map((wake) => [wake.subscriptionId, wake.sentAt]),
	);
	return rows
		.filter((row) => row.status !== "disabled" || sentAtByTrigger.has(row.id))
		.map((row) => {
			const item: OsScheduleRow = {
				kind: "event",
				id: row.id,
				tediId: tedi.id,
				name: EVENT_NAMES[row.adapter] ?? row.adapter,
				source: tedi.displayName ?? tedi.name,
				filter: row.resourceKey,
				checkInWakeAt: sentAtByTrigger.get(row.id) ?? undefined,
				lastResult: row.lastDispatchAt
					? { status: "delivered", at: row.lastDispatchAt }
					: null,
				enabled: row.status === "active",
				cron: null,
				nextRunAt: null,
				canManage: false,
			};
			const at = row.lastDispatchAt ?? sentAtByTrigger.get(row.id);
			usageSources?.set(item, {
				personId: row.personalOwnerUserId ?? tedi.ownerUserId,
				runs: at ? [{ at }] : [],
			});
			return item;
		});
}

export async function readTediSchedules(
	context: BaseContext,
	tedi: Tedi,
	actor: ScheduleActor | null,
	usageSources?: Map<OsScheduleRow, ScheduleUsageSource>,
) {
	const result = await agentAdminFetch(context, tedi, "/__admin/schedules", {
		method: "GET",
		timeoutMs: RUNTIME_TIMEOUT_MS,
	});
	const body =
		"ok" in result && result.ok && isRecord(result.json) ? result.json : null;
	const schedules =
		body?.ok === true && Array.isArray(body.schedules) ? body.schedules : null;
	const canEdit = userHoldsPermission(context, "tedis:update");
	const owner = ownsTedi(actor, tedi) || canEdit;
	const visible = (schedules ?? []).flatMap((raw) => {
		const row = projectTediSchedule(
			raw,
			tedi,
			actor && { userId: actor.userId, ownsTedi: owner, canEdit },
			context.tediId === tedi.id,
		);
		if (!row) return [];
		// The runtime records results by logical name. Guest reminders must not
		// expose the owner's execution receipts alongside their private prompt.
		const name =
			isRecord(raw) && !raw.guestReminder && typeof raw.name === "string"
				? raw.name.trim()
				: "";
		const personId =
			isRecord(raw) && typeof raw.scheduledBy === "string"
				? raw.scheduledBy
				: isRecord(raw) && isRecord(raw.guestReminder)
					? actor?.userId
					: tedi.ownerUserId;
		return [{ row, name, personId }];
	});
	const access = { orgId: tedi.organizationId, tediId: tedi.id };
	const [events, lastRuns, recentRuns] = await Promise.all([
		readTediEventTriggers(context, tedi, actor, usageSources).catch(
			(): OsScheduleRow[] => [],
		),
		listLatestNamedTediCronResults(
			context.db,
			access,
			[...new Set(visible.flatMap(({ name }) => (name ? [name] : [])))].map(
				(name) => ({ name }),
			),
		),
		usageSources
			? listLatestNamedTediCronResults(
					context.db,
					access,
					visible.flatMap(({ row, name }) =>
						name ? [{ name, scheduleId: row.id }] : [],
					),
					RECENT_SCHEDULE_RUNS,
				)
			: [],
	]);
	const lastByName = new Map(
		lastRuns.map(({ schedule, runs }) => [schedule.name, runs[0]]),
	);
	const recentBySchedule = new Map(
		recentRuns.map(({ schedule, runs }) => [schedule.scheduleId, runs]),
	);
	return {
		unavailable: !schedules || Boolean(body?.error),
		items: events.concat(
			visible.map(({ row, name, personId }) => {
				const run = lastByName.get(name);
				const item: OsScheduleRow = run
					? {
							...row,
							lastResult: {
								status:
									run.status === "success"
										? "completed"
										: run.status === "failure"
											? "failed"
											: "running",
								at: run.finishedAt ?? run.startedAt,
							},
						}
					: row;
				usageSources?.set(item, {
					personId,
					runs: (recentBySchedule.get(row.id) ?? []).map(
						({ runId, startedAt }) => ({ id: runId, at: startedAt }),
					),
				});
				return item;
			}),
		),
	};
}

async function operateTediSchedule(
	context: BaseContext,
	input: { tediId: string; id: string },
	action?: OsTediScheduleAction,
) {
	const organizationId = requireOrgId(context);
	const actor = await signedInActor(context, organizationId);
	if (!actor)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a signed-in person can operate a tedi schedule",
		);
	const tedi = await getTediByIdForOrganization(
		context.db,
		input.tediId,
		organizationId,
	);
	if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Schedule not found");
	const result = await agentAdminFetch(
		context,
		tedi,
		action ? "/__admin/schedules/control" : "/__admin/schedules/cancel",
		{
			method: "POST",
			body: {
				id: input.id,
				...(action ? { action } : {}),
				userId: actor.userId,
				ownsTedi:
					ownsTedi(actor, tedi) || userHoldsPermission(context, "tedis:update"),
			},
			// A manual fire can wait up to 30 seconds for the session to be ready.
			timeoutMs: action === "run_now" ? 45_000 : RUNTIME_TIMEOUT_MS,
		},
	);
	if ("status" in result && result.status === 404)
		throw createError(ErrorCodes.NOT_FOUND, "Schedule not found");
	if ("status" in result && result.status === 409)
		throw createError(ErrorCodes.CONFLICT, "This schedule is protected");
	if ("ok" in result && result.ok && isRecord(result.json)) return result.json;
	throw unavailableScheduler();
}

function unavailableScheduler() {
	return createError(
		ErrorCodes.SERVICE_UNAVAILABLE,
		"The tedi scheduler is unavailable",
	);
}

export async function cancelTediSchedule(
	context: BaseContext,
	input: { tediId: string; id: string },
) {
	const result = await operateTediSchedule(context, input);
	if (typeof result.removed !== "boolean") throw unavailableScheduler();
	return { removed: result.removed };
}

export async function controlTediSchedule(
	context: BaseContext,
	input: { tediId: string; id: string; action: OsTediScheduleAction },
) {
	const result = await operateTediSchedule(context, input, input.action);
	if (result.ok === true) return { updated: true as const };
	if (result.ok !== false) throw unavailableScheduler();
	throw createError(
		ErrorCodes.CONFLICT,
		typeof result.error === "string"
			? result.error
			: "The tedi scheduler refused this change.",
	);
}

type TediScheduleResult = z.infer<typeof OsTediScheduleResultSchema>;

async function saveTediSchedule(
	context: BaseContext,
	input: { tediId: string },
	path: "/__admin/schedules/create" | "/__admin/schedules/update",
	body: Record<string, unknown>,
): Promise<TediScheduleResult> {
	const organizationId = requireOrgId(context);
	if (context.tediId && context.tediId !== input.tediId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A tedi can only schedule its own wakes",
		);
	const tedi = await getTediByIdForOrganization(
		context.db,
		input.tediId,
		organizationId,
	);
	if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	// Its runs may use site sign-ins this person saved for the tedi, so only a
	// signed-in person is named; an agent's or the tedi's own edit names nobody.
	const actor = context.ownerHostSessionId
		? null
		: await signedInActor(context, organizationId);
	const result = await agentAdminFetch(context, tedi, path, {
		method: "POST",
		body: { ...body, ...(actor ? { scheduledBy: actor.userId } : {}) },
		timeoutMs: RUNTIME_TIMEOUT_MS,
	});
	if ("status" in result && result.status === 404)
		throw createError(ErrorCodes.NOT_FOUND, "Schedule not found");
	if ("status" in result && result.status === 409)
		throw createError(ErrorCodes.CONFLICT, "This schedule is protected");
	if ("status" in result && result.status === 400)
		throw createError(ErrorCodes.BAD_REQUEST, "Invalid schedule request");
	const json =
		"ok" in result && result.ok && isRecord(result.json) ? result.json : null;
	if (!json)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The tedi scheduler is unavailable",
		);
	if (json.ok !== true || !isRecord(json.job))
		throw createError(
			ErrorCodes.BAD_REQUEST,
			typeof json.error === "string" && json.error
				? json.error
				: "The tedi scheduler refused this schedule",
		);
	const job = json.job;
	const str = (value: unknown) => (typeof value === "string" ? value : null);
	const kind = job.kind === "cron" || job.kind === "every" ? job.kind : "at";
	return {
		schedule: {
			id: str(job.id) ?? "",
			name: str(job.name),
			kind,
			expr: str(job.expr),
			tz: str(job.tz),
			everyMs: typeof job.everyMs === "number" ? job.everyMs : null,
			message: str(job.message),
			session: str(job.sessionTarget),
			nextRunAt: str(job.nextRunIso),
			expiresAt: str(job.expiresAt),
			...(typeof job.stopNotice === "string"
				? { stopNotice: job.stopNotice }
				: {}),
			paused: job.paused === true,
		},
		replacedIds: Array.isArray(json.retiredIds)
			? json.retiredIds.filter((id): id is string => typeof id === "string")
			: [],
	};
}

function tediScheduleJob(input: {
	name?: string;
	kind?: "cron" | "every";
	expr?: string;
	tz?: string;
	everyMs?: number;
	message?: string;
	expiresAt?: string;
}) {
	const schedule = {
		...(input.kind !== undefined ? { kind: input.kind } : {}),
		...(input.expr !== undefined ? { expr: input.expr } : {}),
		...(input.tz !== undefined ? { tz: input.tz } : {}),
		...(input.everyMs !== undefined ? { everyMs: input.everyMs } : {}),
	};
	return {
		...(input.name !== undefined ? { name: input.name } : {}),
		...(input.message !== undefined ? { message: input.message } : {}),
		...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
		...(Object.keys(schedule).length ? { schedule } : {}),
	};
}

export function createTediSchedule(
	context: BaseContext,
	input: z.infer<typeof CreateOsTediScheduleInputSchema>,
) {
	return saveTediSchedule(context, input, "/__admin/schedules/create", {
		job: tediScheduleJob(input),
		sessionKey: input.session,
	});
}

export async function updateTediSchedule(
	context: BaseContext,
	input: z.infer<typeof UpdateOsTediScheduleInputSchema>,
) {
	const job = tediScheduleJob(input);
	if (input.keepGoing) {
		if (Object.keys(job).length || input.session !== undefined)
			throw createError(ErrorCodes.BAD_REQUEST, "Use Keep going on its own");
		return saveTediSchedule(context, input, "/__admin/schedules/update", {
			id: input.id,
			keepGoing: true,
		});
	}
	if (!Object.keys(job).length && input.session === undefined)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Name at least one field to change",
		);
	return saveTediSchedule(context, input, "/__admin/schedules/update", {
		id: input.id,
		job,
		sessionKey: input.session,
	});
}
