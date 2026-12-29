import { setTimeout as delay } from "node:timers/promises";
import type {
	LocalTaskChat,
	LocalTaskResult,
} from "@tedix/api-contract/schemas/local-folder";
import { call } from "./local-rpc";

const READ_MS = 1_500;
const LIVE = new Set<LocalTaskResult["status"]>(["running", "waiting"]);

type FollowUp = { id: string; body: string };

/** The end of a run the app left behind: its chat goes on in the next run. */
export const RUN_LEFT_OPEN = "Tedix was closed or went to another folder.";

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
	takeFollowUp(): Promise<FollowUp | undefined>;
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
			summary: string | null;
			metadata: { localChat?: LocalTaskChat } | null;
		}[];
	}>("workItems/listAttempts", { id: itemId, limit: 1 });
	const last = data[0];
	const chat = last?.metadata?.localChat;
	if (!chat) return;
	if (
		!last.outcome ||
		last.outcome === "expired" ||
		last.summary === RUN_LEFT_OPEN
	)
		return chat;
	const state = await read(chat).catch(() => null);
	return state && LIVE.has(state.status) ? chat : undefined;
}

/**
 * Does a task as a chat of the folder's workspace, with the folder access and
 * approval mode chats have there. Follow-ups become the chat's next messages.
 * `hold` says why the task then waits for the person instead of being done.
 */
export async function runTediTask(
	task: TediTask,
): Promise<{ ok: boolean; text: string; hold?: string }> {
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
		const next =
			state.status === "finished" ? await task.takeFollowUp() : undefined;
		if (state.status === "cancelled") {
			const why = "You stopped Tedi in its chat.";
			return { ok: false, text: why, hold: why };
		}
		if (!next)
			return {
				ok: state.status === "finished",
				text:
					(state.status === "finished" ? state.reply : state.error) ??
					"The chat ended without an answer.",
				hold:
					state.denied && !state.changed
						? "Nothing was changed, because you said no."
						: undefined,
			};
		turnId = next.id;
		text = next.body;
	}
}

async function finishedReply(task: TediTask, chat: LocalTaskChat) {
	let after = 0;
	let changed = false;
	let denied = false;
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
		const more = state.next > after;
		after = state.next;
		changed ||= state.changed;
		denied ||= state.denied;
		for (const step of state.steps) task.step(step);
		if (!LIVE.has(state.status)) {
			// The last events may come in several reads.
			if (more) continue;
			return { ...state, changed, denied };
		}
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
