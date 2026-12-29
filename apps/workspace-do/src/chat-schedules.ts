import { privateMemoryReader } from "./workspace-private-memory";
import { CallNotApplied, parseInput } from "./call-failure";
import * as z from "zod";
import type { WorkspaceStorage } from "./runtime";

export const PRIVATE_TASK_NOTICE =
	"Background tasks cannot read this chat because it contains private organization memory. Schedule the task in a new chat. Reminders still work here.";
const MINUTE = 60_000;
const MAX_ACTIVE_SCHEDULES = 50;
const minutes = z.int().min(1).max(525_600);
const scheduleInput = z.strictObject({
	text: z.string().trim().min(1).max(2_000),
	delayMinutes: minutes,
	repeatMinutes: minutes.optional(),
});
const idInput = z.strictObject({ id: z.uuid() });
const updateInput = idInput
	.extend({
		text: scheduleInput.shape.text.optional(),
		delayMinutes: minutes.optional(),
		repeatMinutes: minutes.optional(),
	})
	.refine(
		(input) =>
			input.text !== undefined ||
			input.delayMinutes !== undefined ||
			input.repeatMinutes !== undefined,
		"Give the text, delayMinutes or repeatMinutes to change.",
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
}

export function chatSchedules(
	storage: WorkspaceStorage,
	turn: {
		turnId: string;
		conversationId: string;
		actorId: string;
		tediId: string | null;
	},
	armAlarm: (dueAt: number) => Promise<void>,
) {
	function checkTask(kind: ChatScheduleRow["kind"]) {
		if (kind === "task" && privateMemoryReader(storage, turn.conversationId))
			throw new CallNotApplied(PRIVATE_TASK_NOTICE);
	}
	async function schedule(kind: ChatScheduleRow["kind"], input: unknown) {
		checkTask(kind);
		const { text, delayMinutes, repeatMinutes } = parseInput(
			scheduleInput,
			input,
		);
		const delay = delayMinutes * MINUTE;
		const repeat = (repeatMinutes ?? 0) * MINUTE;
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

		const dueAt = Date.now() + delay;
		checkCapacity();
		await armAlarm(dueAt);
		// Another call can insert while the alarm is being armed.
		checkCapacity();
		const [row] = storage.exec<{ id: string; due_at: number }>(
			`INSERT INTO chat_schedules
			 (id, conversation_id, source_turn_id, actor_id, kind, text, delay_ms, repeat_ms, due_at, tedi_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
		change: Pick<ChatScheduleRow, "text" | "repeat_ms" | "due_at" | "paused">,
	) {
		if (!change.paused) {
			checkTask(row.kind);
			await armAlarm(change.due_at);
		}
		// The row may have been cancelled while the alarm was being armed.
		own(row.id);
		storage.run(
			"UPDATE chat_schedules SET text = ?, repeat_ms = ?, due_at = ?, paused = ? WHERE id = ?",
			change.text,
			change.repeat_ms,
			change.due_at,
			change.paused,
			row.id,
		);
		return {
			id: row.id,
			nextAt: change.paused ? null : new Date(change.due_at).toISOString(),
		};
	}

	return {
		updateSchedule: async (input: unknown) => {
			const { id, text, delayMinutes, repeatMinutes } = parseInput(
				updateInput,
				input,
			);
			const row = own(id);
			const repeat_ms = repeatMinutes ? repeatMinutes * MINUTE : row.repeat_ms;
			// A new interval counts from now unless the next run was named.
			const wait = delayMinutes
				? delayMinutes * MINUTE
				: repeatMinutes
					? repeat_ms
					: null;
			return save(row, {
				text: text ?? row.text,
				repeat_ms,
				due_at: wait === null ? row.due_at : Date.now() + wait,
				paused: row.paused,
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
						? row.due_at +
							(Math.floor((now - row.due_at) / row.repeat_ms) + 1) *
								row.repeat_ms
						: now;
			return save(row, { ...row, due_at, paused: 0 });
		},
		runScheduleNow: (input: unknown) => {
			const row = own(parseInput(idInput, input).id);
			if (row.paused)
				throw new CallNotApplied("Resume this schedule before running it.");
			return save(row, { ...row, due_at: Date.now() });
		},
		remind: (input: unknown) => schedule("reminder", input),
		scheduleTask: (input: unknown) => schedule("task", input),
		listSchedules: () =>
			storage
				.exec<ChatScheduleRow>(
					`SELECT id, kind, text, due_at, repeat_ms, paused FROM chat_schedules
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
