import * as z from "zod";
import type { WorkspaceStorage } from "./runtime";

const MINUTE = 60_000;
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
			throw new Error("Ask the workspace agent to schedule a repeating task.");
		const { text, delayMinutes, repeatMinutes } = (
			kind === "task" ? taskInput : reminderInput
		).parse(input);
		const delay = delayMinutes * MINUTE;
		const repeat = (repeatMinutes ?? 0) * MINUTE;
		const dueAt = Date.now() + delay;
		await armAlarm(dueAt);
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
				 WHERE conversation_id = ? AND actor_id = ? ORDER BY due_at`,
					turn.conversationId,
					turn.actorId,
				)
				.map((row) => ({
					id: row.id,
					kind: row.kind,
					text: row.text,
					nextAt: new Date(row.due_at).toISOString(),
					repeatMinutes: row.repeat_ms ? row.repeat_ms / MINUTE : null,
				})),
		cancelSchedule: (input: unknown) => {
			const { id } = z.strictObject({ id: z.uuid() }).parse(input);
			const [deleted] = storage.exec<{ id: string }>(
				"DELETE FROM chat_schedules WHERE id = ? AND conversation_id = ? AND actor_id = ? RETURNING id",
				id,
				turn.conversationId,
				turn.actorId,
			);
			if (!deleted)
				throw new Error("No active schedule with that ID in this chat.");
			return { cancelled: true };
		},
	};
}
