import {
	atLocalClock,
	localClock,
	nextCalendarRun,
	nextRunAfter,
} from "@tedix/api-contract/utils/chat-schedule-time";
import {
	ChatCalendarRepeatSchema,
	chatScheduleEditFields,
	type ChatCalendarRepeat,
	type OsChatScheduleRun,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { privateMemoryReader } from "./workspace-private-memory";
import {
	compareRuns,
	type RunChanges,
} from "@tedix/api-contract/utils/run-changes";
import { CallNotApplied, parseInput } from "./call-failure";
import * as z from "zod";
import type { WorkspaceStorage } from "./runtime";
import type { TurnRow } from "./workspace-chat-rows";
import { plainTurnError, turnFailure } from "./turn-failure";

export const PRIVATE_TASK_NOTICE =
	"Background tasks cannot read this chat because it contains private organization memory. Schedule the task in a new chat. Reminders still work here.";
const MINUTE = 60_000;
const DAY = 86_400_000;
const MAX_ACTIVE_SCHEDULES = 50;
const minutes = z.int().min(1).max(525_600);
const clock = z.iso.datetime({ local: true, precision: -1 });
export const scheduleInput = z
	.strictObject({
		text: z.string().trim().min(1).max(2_000),
		delayMinutes: minutes.optional(),
		at: clock.optional(),
		repeatMinutes: minutes.optional(),
		calendarRepeat: ChatCalendarRepeatSchema.optional(),
		paused: z.boolean().optional(),
		notifyOnlyOnChange: z.boolean().optional(),
	})
	.refine(
		(input) =>
			[input.delayMinutes, input.at, input.calendarRepeat].filter(
				(value) => value !== undefined,
			).length === 1,
		"Give one of delayMinutes, at (such as 2027-01-04T09:00), or calendarRepeat.",
	)
	.refine(
		(input) =>
			input.calendarRepeat === undefined || input.repeatMinutes === undefined,
		"Give calendarRepeat or repeatMinutes, not both.",
	);
const idInput = z.strictObject({ id: z.uuid() });
const runNowInput = idInput.extend({
	failedTurnId: z.string().min(1).max(200).optional(),
});
const updateInput = idInput
	.extend({
		...chatScheduleEditFields,
		delayMinutes: minutes.optional(),
		at: clock.optional(),
	})
	.refine(
		(input) =>
			[input.delayMinutes, input.at, input.time, input.calendarRepeat].filter(
				(value) => value !== undefined,
			).length <= 1 &&
			(input.calendarRepeat === undefined || input.repeatMinutes === undefined),
		"Give one way to set the time. Do not combine calendarRepeat with repeatMinutes.",
	)
	.refine(
		({ id: _, ...fields }) =>
			Object.values(fields).some((value) => value !== undefined),
		"Give the text or timing to change.",
	);

export interface ChatScheduleRow {
	id: string;
	conversation_id: string;
	actor_id: string;
	kind: "reminder" | "task";
	text: string;
	repeat_ms: number;
	calendar_repeat: string | null;
	due_at: number;
	/** The tedi that set it and answers its task; null is the workspace agent. */
	tedi_id: string | null;
	created_by: "person" | "agent" | null;
	paused: number;
	/** Where its time of day was named; a repeat in whole days keeps it there. */
	time_zone: string | null;
	notify_on_change: number;
}

export const scheduleTurnResults = {
	running: "running",
	finished: "completed",
	failed: "failed",
	cancelled: "canceled",
	waiting: "awaiting_approval",
} as const satisfies Record<TurnRow["status"], OsChatScheduleRun["status"]>;

export const scheduleTurnPrefix = (id: string) => `chat-schedule:${id}:`;

export const scheduleTrialPrefix = (id: string) =>
	`${scheduleTurnPrefix(id)}0:trial:`;

/** Whether a task run's person asked to hear only about changed results. */
export function notifiesOnlyOnChange(
	storage: WorkspaceStorage,
	turnId: string,
): boolean {
	const [, id] = /^chat-schedule:([^:]+):/.exec(turnId) ?? [];
	if (!id) return false;
	return (
		storage.exec(
			"SELECT id FROM chat_schedules WHERE id = ? AND notify_on_change = 1",
			id,
		).length > 0
	);
}

/**
 * What a finished task run changed since the last run that succeeded. Failed,
 * stopped, waiting and trial runs are never compared with. Call it only for a
 * run that finished: a failed one has nothing to say about changes.
 */
export function scheduledRunChanges(
	storage: WorkspaceStorage,
	conversationId: string,
	turnId: string,
	text: string,
): RunChanges | undefined {
	const [, id] = /^chat-schedule:([^:]+):/.exec(turnId) ?? [];
	if (!id) return undefined;
	const prefix = scheduleTurnPrefix(id);
	const trial = scheduleTrialPrefix(id);
	const [last] = storage.exec<{ text: string; started_at: string }>(
		`SELECT text, started_at FROM turns
		 WHERE turn_id >= ? AND turn_id < ? AND turn_id != ?
		 AND NOT (turn_id >= ? AND turn_id < ?)
		 AND conversation_id = ? AND actor_kind = 'service' AND status = 'finished'
		 ORDER BY started_at DESC, turn_id DESC LIMIT 1`,
		`${prefix}0`,
		`${prefix}:`,
		turnId,
		trial,
		`${trial}\uffff`,
		conversationId,
	);
	if (!last) return { status: "first" };
	const comparison = compareRuns(last.text ?? "", text);
	return {
		...comparison,
		since: last.started_at,
		...(comparison.status === "unchanged" &&
		notifiesOnlyOnChange(storage, turnId)
			? { quiet: true as const }
			: {}),
	};
}

export function scheduleFailureReason(
	storage: WorkspaceStorage,
	conversationId: string,
	turnId: string,
	rawError: string | null,
): string {
	// Prefer the safe text already shown in the answer. The event may have aged
	// out; the turn row keeps the error, which must be translated before use.
	const [event] = storage.exec<{ reason: string | null }>(
		`SELECT json_extract(body, '$.error') AS reason FROM events
		 WHERE turn_id = ? AND conversation_id = ? AND type = 'turn.finished'
		 ORDER BY seq DESC LIMIT 1`,
		turnId,
		conversationId,
	);
	return plainTurnError(
		event?.reason ??
			(rawError ? turnFailure(rawError).error : "No reason was recorded."),
	);
}

export function pastScheduleRuns(
	storage: WorkspaceStorage,
	schedule: Pick<
		ChatScheduleRow,
		"id" | "conversation_id" | "kind" | "repeat_ms" | "calendar_repeat"
	>,
	recentRunLimit?: number,
): OsChatScheduleRun[] | undefined {
	if (schedule.kind !== "task") return undefined;
	const prefix = scheduleTurnPrefix(schedule.id);
	const trialPrefix = scheduleTrialPrefix(schedule.id);
	// Both automatic turns and trials start with a digit after the prefix.
	// An indexed range avoids workerd's short LIKE/GLOB pattern limit.
	const runs = storage
		.exec<Pick<TurnRow, "turn_id" | "started_at" | "status" | "error">>(
			`SELECT turn_id, started_at, status, error FROM turns
			 WHERE turn_id >= ? AND turn_id < ? AND conversation_id = ? AND actor_kind = 'service'
			 ORDER BY started_at DESC, turn_id DESC LIMIT ?`,
			`${prefix}0`,
			`${prefix}:`,
			schedule.conversation_id,
			Math.min(recentRunLimit ?? 20, 20),
		)
		.map((row) => ({
			turnId: row.turn_id,
			startedAt: row.started_at,
			...(row.turn_id.startsWith(trialPrefix) ? { trial: true as const } : {}),
			status: scheduleTurnResults[row.status],
			...(row.status === "failed"
				? {
						reason: scheduleFailureReason(
							storage,
							schedule.conversation_id,
							row.turn_id,
							row.error,
						),
					}
				: {}),
		}));
	if (runs.length || recentRunLimit !== undefined || isRepeating(schedule))
		return runs;
}

function isRepeating(
	row: Pick<ChatScheduleRow, "repeat_ms" | "calendar_repeat">,
) {
	return row.repeat_ms > 0 || row.calendar_repeat !== null;
}

/** The time zone of the person's browser when they last wrote here. */
export const personTimeZoneKey = (actorId: string) =>
	`person-time-zone:${actorId}`;

/** When a request asks to run first. One-time runs in the past are refused. */
export function firstRun(
	input: Omit<z.infer<typeof scheduleInput>, "text">,
	timeZone: string | null,
	now: number,
): number {
	if (input.calendarRepeat)
		return nextCalendarRun(input.calendarRepeat, timeZone ?? "UTC", now);
	if (input.at === undefined) return now + (input.delayMinutes ?? 0) * MINUTE;
	const at = atLocalClock(input.at, timeZone ?? "UTC");
	if (at > now) return at;
	if (!input.repeatMinutes)
		throw new CallNotApplied("That time has passed. Ask for a later one.");
	return nextRunAfter(
		{ dueAt: at, repeatMs: input.repeatMinutes * MINUTE, timeZone },
		now,
	);
}

export function readCalendarRepeat(
	row: Pick<ChatScheduleRow, "calendar_repeat">,
) {
	return row.calendar_repeat
		? ChatCalendarRepeatSchema.parse(JSON.parse(row.calendar_repeat))
		: null;
}

export function nextChatScheduleRun(
	row: ChatScheduleRow,
	now: number,
): number | null {
	const calendar = readCalendarRepeat(row);
	if (calendar) return nextCalendarRun(calendar, row.time_zone ?? "UTC", now);
	return row.repeat_ms > 0
		? nextRunAfter(
				{ dueAt: row.due_at, repeatMs: row.repeat_ms, timeZone: row.time_zone },
				now,
			)
		: null;
}

/** Negative values reserve retry keys for calendar rules in the existing delay column. */
function calendarRetryKey(repeat: ChatCalendarRepeat): number {
	const [hour, minute] = repeat.time.split(":").map(Number);
	const day =
		repeat.frequency === "weekly"
			? repeat.days.reduce((mask, day) => mask | (1 << day), 0)
			: 128 + repeat.day;
	return -(day * 1440 + hour! * 60 + minute!);
}

export function chatSchedules(
	storage: WorkspaceStorage,
	turn: {
		turnId: string;
		conversationId: string;
		actorId: string;
		tediId: string | null;
		createdBy?: "person" | "agent";
		workspaceId?: string;
		timeZone?: string;
	},
	armAlarm: (dueAt: number) => Promise<void>,
) {
	const timeZone = () =>
		turn.timeZone ??
		storage.get<string>(personTimeZoneKey(turn.actorId)) ??
		null;
	function checkTask(kind: ChatScheduleRow["kind"]) {
		if (kind === "task" && privateMemoryReader(storage, turn.conversationId))
			throw new CallNotApplied(PRIVATE_TASK_NOTICE);
	}
	async function schedule(kind: ChatScheduleRow["kind"], input: unknown) {
		checkTask(kind);
		const request = parseInput(scheduleInput, input);
		const { text, calendarRepeat, paused = false } = request;
		const onlyChanges = Number(request.notifyOnlyOnChange ?? false);
		const zone = timeZone() ?? (calendarRepeat ? "UTC" : null);
		const dueAt = firstRun(request, zone, Date.now());
		// A calendar retry uses the rule itself; the next date can move while it waits.
		const delay = calendarRepeat
			? calendarRetryKey(calendarRepeat)
			: request.delayMinutes === undefined
				? dueAt
				: request.delayMinutes * MINUTE;
		const repeat = (request.repeatMinutes ?? 0) * MINUTE;
		function checkCapacity() {
			const [count] = storage.exec<{ total: number }>(
				"SELECT COUNT(*) AS total FROM chat_schedules WHERE conversation_id = ? AND actor_id = ?",
				turn.conversationId,
				turn.actorId,
			);
			if (count!.total < MAX_ACTIVE_SCHEDULES) return;

			// A retry of the same request reuses its row even at capacity.
			const [existing] = storage.exec<{ id: string }>(
				`SELECT id FROM chat_schedules
				 WHERE source_turn_id = ? AND kind = ? AND text = ? AND delay_ms = ? AND repeat_ms = ?`,
				turn.turnId,
				kind,
				text,
				delay,
				repeat,
			);
			if (!existing)
				throw new CallNotApplied(
					`You can have at most ${MAX_ACTIVE_SCHEDULES} active reminders and tasks in this chat. Cancel one before adding another.`,
				);
		}

		checkCapacity();
		if (!paused) {
			await armAlarm(dueAt);
			// Another call can insert while the alarm is being armed.
			checkCapacity();
		}
		const [row] = storage.exec<{ id: string; due_at: number; paused: number }>(
			`INSERT INTO chat_schedules
			 (id, conversation_id, source_turn_id, actor_id, kind, text, delay_ms, repeat_ms, due_at, tedi_id, time_zone, calendar_repeat, created_by, paused, notify_on_change)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (source_turn_id, kind, text, delay_ms, repeat_ms)
			 DO UPDATE SET id = id RETURNING id, due_at, paused`,
			crypto.randomUUID(),
			turn.conversationId,
			turn.turnId,
			turn.actorId,
			kind,
			text,
			delay,
			repeat,
			dueAt,
			turn.tediId,
			zone,
			calendarRepeat ? JSON.stringify(calendarRepeat) : null,
			turn.createdBy ?? null,
			Number(paused),
			onlyChanges,
		);
		return {
			id: row!.id,
			nextAt: row!.paused ? null : new Date(row!.due_at).toISOString(),
		};
	}

	/** A schedule the answering tedi may change: any reminder, or its own task. */
	function own(id: string) {
		const [row] = storage.exec<ChatScheduleRow>(
			`SELECT * FROM chat_schedules
			 WHERE id = ? AND conversation_id = ? AND actor_id = ?
			 AND (kind = 'reminder' OR tedi_id IS ?)`,
			id,
			turn.conversationId,
			turn.actorId,
			turn.tediId,
		);
		if (!row)
			throw new CallNotApplied(
				"No schedule of yours with that ID in this chat. A task another agent set can only be cancelled.",
			);
		return row;
	}

	async function save(
		row: ChatScheduleRow,
		change: Pick<
			ChatScheduleRow,
			| "text"
			| "repeat_ms"
			| "calendar_repeat"
			| "due_at"
			| "paused"
			| "time_zone"
			| "notify_on_change"
		>,
	) {
		if (!change.paused) {
			checkTask(row.kind);
			await armAlarm(change.due_at);
		}
		// The row may have been cancelled while the alarm was being armed.
		own(row.id);
		storage.run(
			"UPDATE chat_schedules SET text = ?, repeat_ms = ?, calendar_repeat = ?, due_at = ?, paused = ?, time_zone = ?, notify_on_change = ? WHERE id = ?",
			change.text,
			change.repeat_ms,
			change.calendar_repeat,
			change.due_at,
			change.paused,
			change.time_zone,
			change.notify_on_change,
			row.id,
		);
		return {
			id: row.id,
			nextAt: change.paused ? null : new Date(change.due_at).toISOString(),
		};
	}

	return {
		updateSchedule: async (input: unknown) => {
			const { id, text, notifyOnlyOnChange, ...time } = parseInput(
				updateInput,
				input,
			);
			const row = own(id);
			const calendar =
				time.calendarRepeat ??
				(time.repeatMinutes === undefined ? readCalendarRepeat(row) : null);
			const repeat_ms = calendar
				? 0
				: (time.repeatMinutes ?? row.repeat_ms / MINUTE) * MINUTE;
			const named = time.delayMinutes !== undefined || time.at !== undefined;
			const zone = named ? timeZone() : (row.time_zone ?? timeZone() ?? "UTC");
			const now = Date.now();
			if (calendar && named)
				throw new CallNotApplied(
					"Use calendarRepeat to change a calendar schedule.",
				);
			if (time.time && (calendar || repeat_ms === 0 || repeat_ms % DAY !== 0))
				throw new CallNotApplied(
					"Use time only for an interval in whole days. For a calendar schedule, give calendarRepeat.",
				);
			let at = time.at;
			if (time.time) {
				const localDate = localClock(
					time.repeatMinutes ? now : row.due_at,
					zone ?? "UTC",
				).slice(0, 10);
				const date = time.repeatMinutes
					? new Date(Date.parse(localDate) + repeat_ms)
							.toISOString()
							.slice(0, 10)
					: localDate;
				at = `${date}T${time.time}`;
			}
			return save(row, {
				text: text ?? row.text,
				notify_on_change: Number(notifyOnlyOnChange ?? row.notify_on_change),
				repeat_ms,
				calendar_repeat: calendar ? JSON.stringify(calendar) : null,
				// A new interval counts from now unless the next run was named.
				due_at: time.calendarRepeat
					? nextCalendarRun(time.calendarRepeat, zone ?? "UTC", now)
					: named || time.time
						? firstRun(
								{
									delayMinutes: time.delayMinutes,
									at,
									repeatMinutes: repeat_ms / MINUTE,
								},
								zone,
								now,
							)
						: time.repeatMinutes
							? now + repeat_ms
							: row.due_at,
				paused: row.paused,
				time_zone:
					named || time.time || time.calendarRepeat ? zone : row.time_zone,
			});
		},
		pauseSchedule: (input: unknown) => {
			const row = own(parseInput(idInput, input).id);
			return save(row, { ...row, paused: 1 });
		},
		resumeSchedule: (input: unknown) => {
			const row = own(parseInput(idInput, input).id);
			// Runs missed while paused are skipped, not made up.
			const now = Date.now();
			const due_at =
				!row.paused || row.due_at > now
					? row.due_at
					: (nextChatScheduleRun(row, now) ?? now);
			return save(row, { ...row, due_at, paused: 0 });
		},
		runScheduleNow: async (input: unknown) => {
			const { id, failedTurnId } = parseInput(runNowInput, input);
			const row = own(id);
			if (row.paused && !failedTurnId)
				throw new CallNotApplied("Resume this schedule before running it.");
			if (
				failedTurnId &&
				(row.kind !== "task" ||
					!isRepeating(row) ||
					!failedTurnId.startsWith(scheduleTurnPrefix(id)) ||
					failedTurnId.startsWith(scheduleTrialPrefix(id)) ||
					!storage.exec(
						`SELECT turn_id FROM turns WHERE turn_id = ? AND conversation_id = ?
						 AND actor_kind = 'service' AND status = 'failed'`,
						failedTurnId,
						row.conversation_id,
					).length)
			)
				throw new CallNotApplied(
					"No failed run of this repeating task has that ID.",
				);
			checkTask(row.kind);
			const now = Date.now();
			// The due time is part of the turn ID. Do not reuse an existing turn.
			const dueAt = storage.exec(
				"SELECT turn_id FROM turns WHERE turn_id = ?",
				`${scheduleTurnPrefix(id)}${now}`,
			).length
				? now + 1
				: now;
			await armAlarm(dueAt);
			if (own(id).paused && !failedTurnId)
				throw new CallNotApplied("Resume this schedule before running it.");
			checkTask(row.kind);
			storage.run(
				"UPDATE chat_schedules SET due_at = ?, paused = 0 WHERE id = ?",
				dueAt,
				id,
			);
			return { id, nextAt: new Date(dueAt).toISOString() };
		},
		remind: (input: unknown) => schedule("reminder", input),
		scheduleTask: (input: unknown) => schedule("task", input),
		listSchedules: () =>
			storage
				.exec<ChatScheduleRow>(
					`SELECT id, conversation_id, kind, text, due_at, repeat_ms, calendar_repeat, time_zone, paused, notify_on_change FROM chat_schedules
					 WHERE conversation_id = ? AND actor_id = ? ORDER BY due_at LIMIT ?`,
					turn.conversationId,
					turn.actorId,
					MAX_ACTIVE_SCHEDULES,
				)
				.map((row) => ({
					id: row.id,
					kind: row.kind,
					text: row.text,
					nextAt: row.paused ? null : new Date(row.due_at).toISOString(),
					paused: Boolean(row.paused),
					notifyOnlyOnChange: Boolean(row.notify_on_change),
					repeatMinutes: row.repeat_ms ? row.repeat_ms / MINUTE : null,
					calendarRepeat: readCalendarRepeat(row),
					timeZone: row.time_zone,
					pastRuns: pastScheduleRuns(storage, row)?.map((run) => ({
						...run,
						answerHref: turn.workspaceId
							? `/chat?${new URLSearchParams({
									workspace: turn.workspaceId,
									conversation: `ws:${turn.workspaceId}:${turn.conversationId}`,
									message: run.turnId,
								})}`
							: undefined,
					})),
				})),
		cancelSchedule: (input: unknown) => {
			const { id } = parseInput(idInput, input);
			const [deleted] = storage.exec<{ id: string }>(
				"DELETE FROM chat_schedules WHERE id = ? AND conversation_id = ? AND actor_id = ? RETURNING id",
				id,
				turn.conversationId,
				turn.actorId,
			);
			if (!deleted)
				throw new CallNotApplied(
					"No active schedule with that ID in this chat.",
				);
			return { cancelled: true };
		},
	};
}
