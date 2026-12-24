import { CallNotApplied, parseInput } from "./call-failure";
import * as z from "zod";
import type { WorkspaceStorage } from "./runtime";

const MINUTE = 60_000;
const MAX_ACTIVE_SCHEDULES = 50;
const minutes = z.int().min(1).max(525_600);
const reminderInput = z.strictObject({
	text: z.string().trim().min(1).max(2_000),
	delayMinutes: minutes,
	repeatMinutes: minutes.optional(),
});
const taskInput = reminderInput.extend({
	repeatMinutes: minutes,
});

export interface ChatScheduleRow {
	id: string;
	conversation_id: string;
	actor_id: string;
	kind: "reminder" | "task";
	text: string;
	repeat_ms: number;
	due_at: number;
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
	async function schedule(kind: ChatScheduleRow["kind"], input: unknown) {
		if (kind === "task" && turn.tediId)
			throw new CallNotApplied(
				"Ask the workspace agent to schedule a repeating task.",
			);
		const { text, delayMinutes, repeatMinutes } = parseInput(
			kind === "task" ? taskInput : reminderInput,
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
			 (id, conversation_id, source_turn_id, actor_id, kind, text, delay_ms, repeat_ms, due_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
		);
		return { id: row!.id, nextAt: new Date(row!.due_at).toISOString() };
	}

	return {
		remind: (input: unknown) => schedule("reminder", input),
		scheduleTask: (input: unknown) => schedule("task", input),
		listSchedules: () =>
			storage
				.exec<ChatScheduleRow>(
					`SELECT id, kind, text, due_at, repeat_ms FROM chat_schedules
					 WHERE conversation_id = ? AND actor_id = ? ORDER BY due_at LIMIT ?`,
					turn.conversationId,
					turn.actorId,
					MAX_ACTIVE_SCHEDULES,
				)
				.map((row) => ({
					id: row.id,
					kind: row.kind,
					text: row.text,
					nextAt: new Date(row.due_at).toISOString(),
					repeatMinutes: row.repeat_ms ? row.repeat_ms / MINUTE : null,
				})),
		cancelSchedule: (input: unknown) => {
			const { id } = parseInput(z.strictObject({ id: z.uuid() }), input);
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
