/**
 * The model port for an organization with Tedix credits off: the turn is
 * answered by Claude Code signed in on the sender's own computer, through the
 * machine queue. Nothing is sent to Tedix's model accounts and no usage is
 * reported, so the turn is never priced against Tedix credits.
 */
import type { AssistantMessage, Context, Message } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	MACHINE_CHAT_TURN_PROMPT_MAX_CHARS,
	MACHINE_WRITE_INPUT_MAX_CHARS,
} from "@tedix/api-contract/schemas/machines";
import type { RunnerChatTurnResult } from "@tedix/api-contract/schemas/runner-chat-turn";
import type { ModelPort } from "./model";

export const RUNNER_MODEL_ID = "claude-code";

/** Keeps the stored call within the queue's input bound after JSON escaping. */
const INPUT_BUDGET_CHARS = MACHINE_WRITE_INPUT_MAX_CHARS - 10_000;
const SYSTEM_MAX_CHARS = 40_000;

const RUNNER_NOTE =
	"\n\nThis reply is written by Claude Code on the person's own computer, because the organization switched Tedix credits off. You have no tools in this reply: answer in text only, and never say you ran code, read files or took an action.";

export interface RunnerTurnPort {
	queue(turn: {
		system: string;
		prompt: string;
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
 */
export function runnerTurnInput(context: Context): {
	system: string;
	prompt: string;
} {
	const system = `${(context.systemPrompt ?? "").slice(0, SYSTEM_MAX_CHARS)}${RUNNER_NOTE}`;
	const lines = context.messages.flatMap((message) => {
		const text = messageText(message).trim();
		if (!text) return [];
		return [`${message.role === "user" ? "Person" : "You"}: ${text}`];
	});
	const ask =
		'\n\nReply to the person\'s last message above as "You". Write only the reply.';
	const fits = (prompt: string) =>
		prompt.length <= MACHINE_CHAT_TURN_PROMPT_MAX_CHARS &&
		JSON.stringify({ system, prompt }).length <= INPUT_BUDGET_CHARS;
	let start = 0;
	let prompt = lines.join("\n\n") + ask;
	while (!fits(prompt) && start < lines.length - 1) {
		start += 1;
		prompt = `(Earlier messages are left out.)\n\n${lines.slice(start).join("\n\n")}${ask}`;
	}
	if (!fits(prompt)) {
		// One message larger than the bound: keep its end.
		const last = lines.at(-1) ?? "";
		prompt = `(The message is cut to its end.)\n\n${last.slice(-(INPUT_BUDGET_CHARS / 2 - system.length))}${ask}`;
	}
	return { system, prompt };
}

function assistantMessage(
	text: string,
	stop: { reason: "stop" } | { reason: "error"; message: string },
): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-completions",
		provider: "tedix-runner",
		model: RUNNER_MODEL_ID,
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
 * waiting for the computer to pick it up, then answering on it.
 */
export function runnerTurnModel(deps: {
	port: RunnerTurnPort;
	onState(machine: string, state: "waiting" | "answering"): void;
	/** Poll interval; a test passes a short one. */
	pollMs?: (elapsedMs: number) => number;
}): ModelPort {
	const pollMs =
		deps.pollMs ?? ((elapsed: number) => (elapsed < 60_000 ? 2_000 : 5_000));
	async function answer(context: Context, signal?: AbortSignal) {
		const queued = await deps.port.queue(runnerTurnInput(context));
		if (queued.status === "refused") throw new Error(queued.message);
		if (queued.status !== "queued")
			throw new Error("Your computer could not be asked to answer.");
		const { callId, machine } = queued;
		deps.onState(machine, "waiting");
		const started = Date.now();
		let answering = false;
		for (;;) {
			await sleep(pollMs(Date.now() - started), signal);
			const read = await deps.port.read(callId);
			if (read.status === "refused") throw new Error(read.message);
			if (read.status !== "call") continue;
			if (read.callStatus === "claimed" && !answering) {
				answering = true;
				deps.onState(machine, "answering");
			}
			if (read.callStatus === "done") return read.result ?? "";
			if (read.callStatus === "expired")
				throw new Error(
					`Your Mac (${machine}) did not come online in time, so nothing answered this message. Tedix credits are off, so Tedix did not answer it either. Start the Tedix runner on it and send the message again.`,
				);
			if (read.callStatus === "failed")
				throw new Error(
					`Claude Code on ${machine} could not answer: ${read.error ?? "no reason was given"}`,
				);
		}
	}
	return {
		id: RUNNER_MODEL_ID,
		supportsImages: false,
		// The queue bounds the prompt; compaction keeps the transcript within it.
		contextWindow: 48_000,
		maxOutputTokens: 8_000,
		responseMetadata: () => ({ model: RUNNER_MODEL_ID, usageReported: false }),
		stream(context, options) {
			const stream = new AssistantMessageEventStream();
			void answer(context, options?.signal).then(
				(text) => {
					const message = assistantMessage(text, { reason: "stop" });
					stream.push({ type: "start", partial: message });
					stream.push({
						type: "text_start",
						contentIndex: 0,
						partial: message,
					});
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: text,
						partial: message,
					});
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
					const message = assistantMessage("", {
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
