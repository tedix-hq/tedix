import { setTimeout as delay } from "node:timers/promises";
import type {
	LocalTaskChat,
	LocalTaskResult,
} from "@tedix/api-contract/schemas/local-folder";
import { call } from "./local-rpc";

const READ_MS = 1_500;
const LIVE = new Set<LocalTaskResult["status"]>(["running", "waiting"]);

type FollowUp = { id: string; body: string };

export interface TediTask {
	chat: LocalTaskChat;
	text: string;
	/** The person pressed Stop: ends the reply. */
	stop: AbortSignal;
	/** The app closes or the run was lost: leaves the reply to finish. */
	leave: AbortSignal;
	step(text: string): void;
	/** Says once per wait that the chat needs the person's approval. */
	needsApproval(chat: LocalTaskChat): void;
	takeFollowUp(): FollowUp | undefined;
}

const read = (chat: LocalTaskChat, after?: number) =>
	call<LocalTaskResult>("osWorkspaces/workspaces/localTask", {
		workspaceId: chat.workspaceId,
		turnId: chat.turnId,
		...(after ? { after } : {}),
	});

/**
 * The chat to go on with: of a run that never reported its end, so the app
 * closed meanwhile, or one still answering. Doing it anew could repeat changes.
 */
export async function unfinishedTaskChat(
	itemId: string,
): Promise<LocalTaskChat | undefined> {
	const { data } = await call<{
		data: {
			outcome: string | null;
			metadata: { localChat?: LocalTaskChat } | null;
		}[];
	}>("workItems/listAttempts", { id: itemId, limit: 1 });
	const last = data[0];
	const chat = last?.metadata?.localChat;
	if (!chat) return;
	if (!last.outcome || last.outcome === "expired") return chat;
	const state = await read(chat).catch(() => null);
	return state && LIVE.has(state.status) ? chat : undefined;
}

/**
 * Does a task as a chat of the folder's workspace, with the folder access and
 * approval mode chats have there. Follow-ups become the chat's next messages.
 */
export async function runTediTask(
	task: TediTask,
): Promise<{ ok: boolean; text: string }> {
	let { turnId } = task.chat;
	let { text } = task;
	const { workspaceId, chatId } = task.chat;
	for (;;) {
		const chat = { workspaceId, chatId, turnId };
		await call("osWorkspaces/workspaces/runLocalTask", {
			action: "start",
			...chat,
			text,
		});
		const state = await finishedReply(task, chat);
		const next = state.status === "finished" ? task.takeFollowUp() : undefined;
		if (!next)
			return {
				ok: state.status === "finished",
				text:
					(state.status === "finished" ? state.reply : state.error) ??
					"The chat ended without an answer.",
			};
		turnId = next.id;
		text = next.body;
	}
}

async function finishedReply(task: TediTask, chat: LocalTaskChat) {
	let after = 0;
	let asked = false;
	let stopped = false;
	for (;;) {
		task.leave.throwIfAborted();
		if (task.stop.aborted && !stopped) {
			stopped = true;
			await call("osWorkspaces/workspaces/runLocalTask", {
				action: "stop",
				workspaceId: chat.workspaceId,
				turnId: chat.turnId,
			});
		}
		const state = await read(chat, after);
		for (const step of state.steps) {
			after = Math.max(after, step.seq);
			task.step(step.text);
		}
		if (!LIVE.has(state.status)) return state;
		if (state.approvals && !asked) {
			task.step("Waiting for your approval");
			task.needsApproval(chat);
		}
		asked = state.approvals > 0;
		await delay(READ_MS, undefined, {
			signal: stopped ? task.leave : AbortSignal.any([task.leave, task.stop]),
		}).catch(() => {});
	}
}
