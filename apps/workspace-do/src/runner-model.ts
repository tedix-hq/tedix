/** Chat on the member's machine reports no billable model usage. */
import {
	isLocalChatModelId,
	isOwnPlanModelId,
	OWN_CLAUDE_MODEL_ID,
	OWN_PLAN_MODELS,
	type OwnPlanModelId,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import type { AssistantMessage, Context, Message } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	MACHINE_CHAT_TURN_PROMPT_MAX_CHARS,
	MACHINE_WRITE_INPUT_MAX_CHARS,
} from "@tedix/api-contract/schemas/machine-constants";
import type { RunnerChatTurnResult } from "@tedix/api-contract/schemas/runner-chat-turn";
import {
	ChatFileMimeTypeSchema,
	type RunnerChatFile,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import {
	IMAGE_BYTES,
	IMAGE_COUNT,
	OWN_PLAN_FILE_TYPES,
	type WorkspaceUserMessage,
} from "./attachments";
import type { ModelPort } from "./model";

/** Keeps the stored call within the queue's input bound after JSON escaping. */
const INPUT_BUDGET_CHARS = MACHINE_WRITE_INPUT_MAX_CHARS - 10_000;
const SYSTEM_MAX_CHARS = 60_000;

const TEXT_ONLY_NOTE =
	" You have no tools in this reply: answer in text only from the conversation and what is attached to it, and never say you ran code, searched files or took an action.";

/** Reads in a row without the computer's connection before it counts as gone; a reconnect takes seconds. */
const MISSED_READS_BEFORE_AWAY = 3;

export type RunnerTurnState = "waiting" | "answering" | "away";

export interface RunnerTurnPort {
	queue(turn: {
		system: string;
		prompt: string;
		files?: RunnerChatFile[];
	}): Promise<RunnerChatTurnResult>;
	read(callId: string): Promise<RunnerChatTurnResult>;
}

function messageText(message: Message): string {
	if (message.role === "toolResult") return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.filter(Boolean)
		.join("\n");
}

/**
 * The conversation as plain text, newest last, cut from the front to fit.
 * Tool calls and their results are left out: the computer has no tools.
 * Pictures and scans of the person's messages go along, newest first.
 */
export function runnerTurnInput(
	context: Context,
	local = false,
	plan: OwnPlanModelId = OWN_CLAUDE_MODEL_ID,
): {
	system: string;
	prompt: string;
	files?: RunnerChatFile[];
} {
	const { agent } = OWN_PLAN_MODELS[plan];
	const files = local ? [] : chatFiles(context.messages, plan);
	const budget = local ? 16_000 : INPUT_BUDGET_CHARS;
	const instructions = (context.systemPrompt ?? "").slice(
		0,
		local ? 3_000 : SYSTEM_MAX_CHARS,
	);
	const source = local
		? ""
		: `This reply is written by ${agent} on the person's own computer, on their own plan.`;
	const system = `${instructions}\n\n${source}${TEXT_ONLY_NOTE}`;
	const said = context.messages.flatMap((message) => {
		const attached =
			message.role === "user"
				? ((message as WorkspaceUserMessage).imageAttachments ?? [])
				: [];
		const names = files
			.filter((file) =>
				attached.some(({ resourceId }) => resourceId === file.resourceId),
			)
			.map(
				(file) =>
					`${JSON.stringify(file.name)} (file ${files.indexOf(file) + 1})`,
			);
		const missing = local ? 0 : attached.length - names.length;
		const text = [
			messageText(message).trim(),
			names.length ? `[Attached here: ${names.join(", ")}]` : "",
			missing
				? `[${missing} more attached, but not readable in this reply]`
				: "",
		]
			.filter(Boolean)
			.join("\n");
		if (!text) return [];
		return [`${message.role === "user" ? "Person" : "You"}: ${text}`];
	});
	const ask =
		'\n\nReply to the person\'s last message above as "You". Write only the reply.';
	const fits = (prompt: string) =>
		prompt.length <= MACHINE_CHAT_TURN_PROMPT_MAX_CHARS &&
		JSON.stringify({ system, prompt }).length <= budget;
	let start = 0;
	let prompt = said.join("\n\n") + ask;
	while (!fits(prompt) && start < said.length - 1) {
		start += 1;
		prompt = `(Earlier messages are left out.)\n\n${said.slice(start).join("\n\n")}${ask}`;
	}
	if (!fits(prompt)) {
		// One message larger than the bound: keep its end.
		const last = said.at(-1) ?? "";
		prompt = `(The message is cut to its end.)\n\n${last.slice(-(budget / 2 - system.length))}${ask}`;
	}
	return { system, prompt, ...(files.length ? { files } : {}) };
}

/** The files of the person's messages this program can look at, oldest first. */
function chatFiles(
	messages: Message[],
	plan: OwnPlanModelId,
): RunnerChatFile[] {
	const chosen = new Map<string, RunnerChatFile>();
	let room = IMAGE_BYTES;
	for (const message of messages.toReversed()) {
		if (message.role !== "user") continue;
		for (const file of (message as WorkspaceUserMessage).imageAttachments ??
			[]) {
			const mimeType = ChatFileMimeTypeSchema.safeParse(file.mimeType).data;
			if (
				!mimeType ||
				!OWN_PLAN_FILE_TYPES[plan].has(mimeType) ||
				chosen.has(file.resourceId) ||
				chosen.size === IMAGE_COUNT ||
				file.size > room
			)
				continue;
			room -= file.size;
			chosen.set(file.resourceId, {
				resourceId: file.resourceId,
				name: (file.title ?? "Attached file").slice(0, 300),
				mimeType,
				size: file.size,
			});
		}
	}
	return [...chosen.values()].reverse();
}

function assistantMessage(
	id: string,
	text: string,
	stop: { reason: "stop" } | { reason: "error"; message: string },
): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-completions",
		provider: "tedix-runner",
		model: id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: stop.reason,
		...(stop.reason === "error" ? { errorMessage: stop.message } : {}),
		timestamp: Date.now(),
	};
}

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", stop);
			resolve();
		}, ms);
		const stop = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", stop, { once: true });
	});

/**
 * Answer through the sender's computer. `onState` reports where the turn is:
 * waiting for the computer to pick it up, answering on it, or away when the
 * computer loses its connection while it answers.
 */
export function runnerTurnModel(deps: {
	port: RunnerTurnPort;
	/** The computer model picked for the chat; without one, Claude Code answers. */
	modelId?: string;
	onState(machine: string, state: RunnerTurnState): void;
	/** Poll interval; a test passes a short one. */
	pollMs?: (elapsedMs: number) => number;
}): ModelPort {
	const pollMs =
		deps.pollMs ?? ((elapsed: number) => (elapsed < 60_000 ? 2_000 : 5_000));
	const local = isLocalChatModelId(deps.modelId);
	const plan = isOwnPlanModelId(deps.modelId)
		? deps.modelId
		: OWN_CLAUDE_MODEL_ID;
	const id = local && deps.modelId ? deps.modelId : plan;
	const { agent } = OWN_PLAN_MODELS[plan];
	let refusalCode: string | null = null;
	async function answer(
		context: Context,
		onText: (text: string) => void,
		signal?: AbortSignal,
	) {
		refusalCode = null;
		signal?.throwIfAborted();
		const queued = await deps.port.queue(runnerTurnInput(context, local, plan));
		if (queued.status === "refused") {
			refusalCode = queued.code ?? null;
			throw new Error(queued.message);
		}
		if (queued.status !== "queued")
			throw new Error("Your computer could not be asked to answer.");
		const { callId, machine } = queued;
		deps.onState(machine, "waiting");
		const started = Date.now();
		let state: RunnerTurnState = "waiting";
		const report = (next: RunnerTurnState) => {
			if (next === state) return;
			state = next;
			deps.onState(machine, next);
		};
		// A computer without an open connection only polls, so it is never "away".
		let wasConnected = false;
		let missedReads = 0;
		for (;;) {
			await sleep(pollMs(Date.now() - started), signal);
			const read = await deps.port.read(callId);
			if (read.status === "refused") {
				refusalCode = read.code ?? null;
				throw new Error(read.message);
			}
			if (read.status !== "call") continue;
			if (read.callStatus === "claimed") {
				wasConnected ||= read.connected === true;
				missedReads = wasConnected && !read.connected ? missedReads + 1 : 0;
				report(missedReads >= MISSED_READS_BEFORE_AWAY ? "away" : "answering");
			}
			if (read.callStatus === "claimed" && local && read.result)
				onText(read.result);
			if (read.callStatus === "done") {
				const text = read.result ?? "";
				onText(text);
				return text;
			}
			if (read.callStatus === "expired")
				throw new Error(
					`Your computer (${machine}) was not online in time to answer. Open Tedix on it, check that it is online, and send the message again.`,
				);
			if (read.callStatus === "failed")
				// A whole sentence, or the chat shows its general text instead.
				throw new Error(
					`${local ? "The local model" : agent} on ${machine} could not answer: ${(read.error ?? "no reason was given").replace(/([^.!?])$/, "$1.")}`,
				);
		}
	}
	return {
		id,
		supportsImages: false,
		takesFileReferences: !local,
		// The queue bounds the prompt; compaction keeps the transcript within it.
		// It leaves room for one message with full file texts and a follow-up.
		contextWindow: local ? 48_000 : 64_000,
		maxOutputTokens: 8_000,
		responseMetadata: () => ({ model: id, usageReported: false }),
		admissionRefusalCode: () => refusalCode,
		stream(context, options) {
			const stream = new AssistantMessageEventStream();
			let textSoFar = "";
			const onText = (text: string) => {
				if (!text.startsWith(textSoFar) || text.length === textSoFar.length)
					return;
				const partial = assistantMessage(id, text, { reason: "stop" });
				if (!textSoFar) {
					stream.push({ type: "start", partial });
					stream.push({ type: "text_start", contentIndex: 0, partial });
				}
				stream.push({
					type: "text_delta",
					contentIndex: 0,
					delta: text.slice(textSoFar.length),
					partial,
				});
				textSoFar = text;
			};
			void answer(context, onText, options?.signal).then(
				(text) => {
					const message = assistantMessage(id, text, { reason: "stop" });
					if (text)
						stream.push({
							type: "text_end",
							contentIndex: 0,
							content: text,
							partial: message,
						});
					stream.push({ type: "done", reason: "stop", message });
					stream.end(message);
				},
				(error: unknown) => {
					const aborted = options?.signal?.aborted === true;
					const message = assistantMessage(id, "", {
						reason: "error",
						message: aborted
							? "cancelled by user"
							: error instanceof Error
								? error.message
								: String(error),
					});
					if (aborted) message.stopReason = "aborted";
					stream.push({
						type: "error",
						reason: message.stopReason as "error" | "aborted",
						error: message,
					});
					stream.end(message);
				},
			);
			return stream;
		},
	};
}
