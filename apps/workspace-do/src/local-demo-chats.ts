import type { Message } from "@earendil-works/pi-ai";
import { scheduledRunChanges } from "./chat-schedules";
import type { WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import type { WireEvent, WireEventBody } from "./wire-events";

export interface LocalDemoChats {
	personId: string;
	tediId: string;
	reminder?: { id: string; conversationId: string; text: string };
	conversations: {
		id: string;
		title: string;
		/** A repeating task; its runs are the turns named `chat-schedule:`. */
		task?: { id: string; text: string };
		turns: {
			id: string;
			at: string;
			question: string;
			reply: string;
			failed?: true;
		}[];
	}[];
}

export function seedLocalDemoChats(
	scope: WorkspaceScope,
	{ personId, tediId, conversations }: LocalDemoChats,
	store: WorkspaceStorage,
	events: SqlEventLedger,
	recordActivity: (event: WireEvent) => void,
): boolean {
	// Checked inside the caller's transaction so retries preserve read state,
	// titles and chats the person has deleted.
	if (store.get("local-demo-chats-seeded")) return false;
	store.put("activity-scope", scope);
	for (const { id, title, task, turns } of conversations) {
		const first = turns[0]!.at;
		const last = new Date(Date.parse(turns.at(-1)!.at) + 60_000).toISOString();
		store.run(
			"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at) VALUES (?, ?, ?, ?, ?)",
			id,
			title,
			first,
			last,
			last,
		);
		if (task)
			store.run(
				`INSERT INTO chat_schedules
				 (id, conversation_id, source_turn_id, actor_id, kind, text, delay_ms, repeat_ms, due_at, tedi_id, created_by, notify_on_change)
				 VALUES (?, ?, ?, ?, 'task', ?, 0, ?, ?, ?, 'person', 1)`,
				task.id,
				id,
				`local-demo:${task.id}`,
				personId,
				task.text,
				7 * 86_400_000,
				Date.parse(last) + 7 * 86_400_000,
				tediId,
			);
		for (const { id: turnId, at, question, reply, failed } of turns) {
			const finishedAt = new Date(Date.parse(at) + 60_000).toISOString();
			const run = turnId.startsWith("chat-schedule:");
			const append = (body: WireEventBody, time: string) =>
				events.append(id, body, { broadcast: false, at: time });
			const started = append(
				{
					type: "turn.started",
					turnId,
					text: question,
					authorId: run ? "workspace_object" : personId,
					authorKind: "person",
					respondingTediId: tediId,
				},
				at,
			);
			store.run(
				"INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, tedi_id, text, first_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				turnId,
				id,
				at,
				finishedAt,
				failed ? "failed" : "finished",
				run ? "workspace_object" : personId,
				run ? "service" : "user",
				tediId,
				reply,
				started.seq,
			);
			if (!failed)
				append(
					{ type: "assistant.done", turnId, messageId: turnId, text: reply },
					finishedAt,
				);
			const runChanges = failed
				? undefined
				: scheduledRunChanges(store, id, turnId, reply);
			recordActivity(started);
			recordActivity(
				append(
					{
						type: "turn.finished",
						turnId,
						status: failed ? "error" : "done",
						...(failed ? { error: reply } : {}),
						...(runChanges ? { runChanges } : {}),
						durationMs: 60_000,
					},
					finishedAt,
				),
			);
			if (failed) continue;
			const assistant: Message = {
				role: "assistant",
				content: [{ type: "text", text: reply }],
				timestamp: Date.parse(finishedAt),
				api: "openai-completions",
				provider: "tedix-local-demo",
				model: "recorded",
				stopReason: "stop",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			store.run(
				"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?), (?, ?, ?, ?)",
				id,
				turnId,
				at,
				JSON.stringify({
					role: "user",
					content: question,
					timestamp: Date.parse(at),
				}),
				id,
				turnId,
				finishedAt,
				JSON.stringify(assistant),
			);
		}
	}
	store.put("local-demo-chats-seeded", true);
	return true;
}

/** Seed a due reminder, leaving its execution to the normal chat alarm. */
export function seedLocalDemoReminder(
	{ reminder, personId }: LocalDemoChats,
	store: WorkspaceStorage,
): number | undefined {
	if (!reminder) return;
	if (!store.get("local-demo-reminder-seeded")) {
		const dayMs = 86_400_000;
		store.run(
			`INSERT INTO chat_schedules
			 (id, conversation_id, source_turn_id, actor_id, kind, text, delay_ms, repeat_ms, due_at, created_by)
			 SELECT ?, id, ?, ?, 'reminder', ?, 0, ?, ?, 'person'
			 FROM conversations WHERE id = ? ON CONFLICT DO NOTHING`,
			reminder.id,
			`local-demo:${reminder.id}`,
			personId,
			reminder.text,
			dayMs,
			Date.now(),
			reminder.conversationId,
		);
		store.put("local-demo-reminder-seeded", true);
	}
	return store.exec<{ due_at: number }>(
		"SELECT due_at FROM chat_schedules WHERE id = ? AND paused = 0",
		reminder.id,
	)[0]?.due_at;
}
