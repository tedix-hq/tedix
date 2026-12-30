import {
	atLocalClock,
	nextRunAfter,
} from "@tedix/api-contract/utils/chat-schedule-time";
import type { OsChatScheduleRun } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { privateMemoryReader } from "./workspace-private-memory";
import { CallNotApplied, parseInput } from "./call-failure";
import * as z from "zod";
import type { WorkspaceStorage } from "./runtime";
import type { TurnRow } from "./workspace-chat-rows";
import { plainTurnError, turnFailure } from "./turn-failure";

export const PRIVATE_TASK_NOTICE =
	"Background tasks cannot read this chat because it contains private organization memory. Schedule the task in a new chat. Reminders still work here.";
const MINUTE = 60_000;
const MAX_ACTIVE_SCHEDULES = 50;
const minutes = z.int().min(1).max(525_600);
const clock = z.iso.datetime({ local: true, precision: -1 });
const scheduleInput = z
	.strictObject({
		text: z.string().trim().min(1).max(2_000),
		delayMinutes: minutes.optional(),
		at: clock.optional(),
		repeatMinutes: minutes.optional(),
	})
	.refine(
		(input) => (input.delayMinutes === undefined) !== (input.at === undefined),
		"Give either delayMinutes or at, such as 2027-01-04T09:00.",
	);
const idInput = z.strictObject({ id: z.uuid() });
const runNowInput = idInput.extend({
	failedTurnId: z.string().min(1).max(200).optional(),
});
const updateInput = idInput
	.extend({
		text: scheduleInput.shape.text.optional(),
		delayMinutes: minutes.optional(),
		at: clock.optional(),
		repeatMinutes: minutes.optional(),
	})
	.refine(
		(input) => input.delayMinutes === undefined || input.at === undefined,
		"Give either delayMinutes or at, not both.",
	)
	.refine(
		(input) =>
			input.text !== undefined ||
			input.delayMinutes !== undefined ||
			input.at !== undefined ||
			input.repeatMinutes !== undefined,
		"Give the text, delayMinutes, at or repeatMinutes to change.",
	);

export interface ChatScheduleRow {
	id: string;
	conversation_id: string;
	actor_id: string;
	kind: "reminder" | "task";
	text: string;
	repeat_ms: number;
	due_at: number;
	/** The tedi that set it and answers its task; null is the workspace agent. */
	tedi_id: string | null;
	paused: number;
	/** Where its time of day was named; a repeat in whole days keeps it there. */
	time_zone: string | null;
}

export const scheduleTurnResults = {
	running: "running",
	finished: "completed",
	failed: "failed",
	cancelled: "canceled",
	waiting: "awaiting_approval",
} as const satisfies Record<TurnRow["status"], OsChatScheduleRun["status"]>;

export const scheduleTurnPrefix = (id: string) => `chat-schedule:${id}:`;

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
		"id" | "conversation_id" | "kind" | "repeat_ms"
	>,
): OsChatScheduleRun[] | undefined {
	if (schedule.kind !== "task" || !schedule.repeat_ms) return undefined;
	const prefix = scheduleTurnPrefix(schedule.id);
	// The suffix is a numeric due time. An indexed range avoids workerd's
	// short LIKE/GLOB pattern limit.
	return storage
		.exec<Pick<TurnRow, "turn_id" | "started_at" | "status" | "error">>(
			`SELECT turn_id, started_at, status, error FROM turns
			 WHERE turn_id >= ? AND turn_id < ? AND conversation_id = ? AND actor_kind = 'service'
			 ORDER BY started_at DESC, turn_id DESC LIMIT 20`,
			`${prefix}0`,
			`${prefix}:`,
			schedule.conversation_id,
		)
		.map((row) => ({
			turnId: row.turn_id,
			startedAt: row.started_at,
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
}

/** The time zone of the person's browser when they last wrote here. */
export const personTimeZoneKey = (actorId: string) =>
	`person-time-zone:${actorId}`;

/** When a request asks to run first. One-time runs in the past are refused. */
export function firstRun(
	input: { delayMinutes?: number; at?: string; repeatMinutes?: number },
	timeZone: string | null,
	now: number,
): number {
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

export function chatSchedules(
	storage: WorkspaceStorage,
	turn: {
		turnId: string;
		conversationId: string;
		actorId: string;
		tediId: string | null;
		workspaceId?: string;
	},
	armAlarm: (dueAt: number) => Promise<void>,
) {
	const timeZone = () =>
		storage.get<string>(personTimeZoneKey(turn.actorId)) ?? null;
	function checkTask(kind: ChatScheduleRow["kind"]) {
		if (kind === "task" && privateMemoryReader(storage, turn.conversationId))
			throw new CallNotApplied(PRIVATE_TASK_NOTICE);
	}
	async function schedule(kind: ChatScheduleRow["kind"], input: unknown) {
		checkTask(kind);
		const request = parseInput(scheduleInput, input);
		const { text } = request;
		const zone = timeZone();
		const dueAt = firstRun(request, zone, Date.now());
		// A retry of the same request must find its row: a named time is the same.
		const delay =
			request.delayMinutes === undefined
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
		await armAlarm(dueAt);
		// Another call can insert while the alarm is being armed.
		checkCapacity();
		const [row] = storage.exec<{ id: string; due_at: number }>(
			`INSERT INTO chat_schedules
			 (id, conversation_id, source_turn_id, actor_id, kind, text, delay_ms, repeat_ms, due_at, tedi_id, time_zone)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (source_turn_id, kind, text, delay_ms, repeat_ms)
			 DO UPDATE SET id = id RETURNING id, due_at`,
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
		);
		return { id: row!.id, nextAt: new Date(row!.due_at).toISOString() };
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
			"text" | "repeat_ms" | "due_at" | "paused" | "time_zone"
		>,
	) {
		if (!change.paused) {
			checkTask(row.kind);
			await armAlarm(change.due_at);
		}
		// The row may have been cancelled while the alarm was being armed.
		own(row.id);
		storage.run(
			"UPDATE chat_schedules SET text = ?, repeat_ms = ?, due_at = ?, paused = ?, time_zone = ? WHERE id = ?",
			change.text,
			change.repeat_ms,
			change.due_at,
			change.paused,
			change.time_zone,
			row.id,
		);
		return {
			id: row.id,
			nextAt: change.paused ? null : new Date(change.due_at).toISOString(),
		};
	}

	return {
		updateSchedule: async (input: unknown) => {
			const { id, text, ...time } = parseInput(updateInput, input);
			const row = own(id);
			const repeat_ms = time.repeatMinutes
				? time.repeatMinutes * MINUTE
				: row.repeat_ms;
			const named = time.delayMinutes !== undefined || time.at !== undefined;
			const zone = named ? timeZone() : row.time_zone;
			return save(row, {
				text: text ?? row.text,
				repeat_ms,
				// A new interval counts from now unless the next run was named.
				due_at: named
					? firstRun(
							{ ...time, repeatMinutes: repeat_ms / MINUTE },
							zone,
							Date.now(),
						)
					: time.repeatMinutes
						? Date.now() + repeat_ms
						: row.due_at,
				paused: row.paused,
				time_zone: zone,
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
					: row.repeat_ms
						? nextRunAfter(
								{
									dueAt: row.due_at,
									repeatMs: row.repeat_ms,
									timeZone: row.time_zone,
								},
								now,
							)
						: now;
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
					!row.repeat_ms ||
					!failedTurnId.startsWith(scheduleTurnPrefix(id)) ||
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
					`SELECT id, conversation_id, kind, text, due_at, repeat_ms, paused FROM chat_schedules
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
					repeatMinutes: row.repeat_ms ? row.repeat_ms / MINUTE : null,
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
