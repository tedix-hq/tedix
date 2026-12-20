import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionMessage } from "agents/sessions";
import {
	type ConversationView,
	type LiveState,
	type SubmissionRecord,
	type EntryRecord,
} from "@earendil-works/pi-durable";
import { entrySessionMessage } from "./pi-session-messages";

export { PiImageBridge } from "./pi-image-bridge";

const liveState = (view: ConversationView): LiveState =>
	(view.docs["pi.live"] ?? {}) as LiveState;

/** Snapshot transport frame of one watched conversation view. */
export function piEventFrames(
	view: ConversationView,
	display: (entry: EntryRecord) => SessionMessage | null = entrySessionMessage,
): readonly Record<string, unknown>[] {
	const live = liveState(view);
	const partial = live.generation?.message as AssistantMessage | undefined;
	const partialMessage: SessionMessage | undefined = partial
		? {
				id: `pi-generation:${partial.timestamp}:${live.generation?.attempt ?? 0}`,
				role: "assistant",
				createdAt: new Date(partial.timestamp),
				parts: partial.content.map((block) =>
					block.type === "text"
						? { type: "text", text: block.text }
						: block.type === "thinking"
							? { type: "reasoning", text: block.thinking }
							: {
									type: "dynamic-tool",
									toolName: block.name,
									toolCallId: block.id,
									input: block.arguments,
									state: "input-available",
								},
				),
			}
		: undefined;
	return [
		{
			type: "data-pi-snapshot",
			data: {
				messages: view.entries.map(display).filter(Boolean),
				...(partialMessage ? { partialMessage } : {}),
				tools: (live.tools ?? []).map((tool) => ({
					toolCallId: tool.callId,
					toolName: tool.name,
					status: tool.status,
					...(tool.output === undefined ? {} : { output: tool.output }),
				})),
			},
		},
	];
}

/** Whether a watched view already shows a settled submission: its placement is
 * in view and the run no longer owns it, so every frame before it was emitted. */
export function piViewShowsSettlement(
	view: ConversationView,
	stored: SubmissionRecord | undefined,
): boolean {
	if (!stored || stored.status === "queued" || stored.status === "placed")
		return false;
	const entry = "entry" in stored ? stored.entry : undefined;
	if (entry === undefined) return true;
	const reached =
		(view.before !== undefined && view.before >= entry) ||
		view.entries.some((item) => item.id >= entry);
	return reached && !liveState(view).run?.inputs.includes(stored.id);
}

/**
 * UI SDK transport frames diffed from successive values of one conversation
 * watch; native terminal receipt remains the sole completion authority. One
 * watch owns one projection so folded commits never duplicate emitted deltas.
 */
export function createPiEventProjection(
	display: (entry: EntryRecord) => SessionMessage | null = entrySessionMessage,
): (view: ConversationView) => readonly Record<string, unknown>[] {
	let first = true;
	let messageId = 0;
	let partialKey: string | undefined;
	let streaming = false;
	let lastEntry = -Infinity;
	const blocks = new Map<
		string,
		{ type: "text" | "thinking"; text: string; ended: boolean }
	>();
	const started = new Set<string>();
	const calls = new Set<string>();
	const outputs = new Set<string>();
	const failures = new Set<string>();
	const projectBlock = (
		index: number,
		block: AssistantMessage["content"][number],
		end = false,
	): Record<string, unknown>[] => {
		if (block.type === "toolCall") {
			// Streamed arguments are partial; the finalized call is emitted at the end.
			if (!end) {
				if (started.has(block.id)) return [];
				started.add(block.id);
				return [
					{
						type: "tool-input-start",
						toolCallId: block.id,
						toolName: block.name,
					},
				];
			}
			if (calls.has(block.id)) return [];
			calls.add(block.id);
			return [
				{
					type: "tool-input-available",
					toolCallId: block.id,
					toolName: block.name,
					input: block.arguments,
				},
			];
		}
		const type = block.type;
		const value = type === "text" ? block.text : block.thinking;
		const key = type === "text" ? String(index) : `thinking:${index}`;
		const prior = blocks.get(key);
		const id = `${messageId}:${key}`;
		const frames: Record<string, unknown>[] = [];
		if (!prior)
			frames.push({
				type: type === "text" ? "text-start" : "reasoning-start",
				id,
			});
		if (prior && !value.startsWith(prior.text))
			throw new Error("Native Pi snapshot rewrote an emitted content block");
		const delta = value.slice(prior?.text.length ?? 0);
		if (delta)
			frames.push({
				type: type === "text" ? "text-delta" : "reasoning-delta",
				id,
				delta,
			});
		if (end && !prior?.ended)
			frames.push({ type: type === "text" ? "text-end" : "reasoning-end", id });
		blocks.set(key, { type, text: value, ended: end || !!prior?.ended });
		return frames;
	};
	const projectContent = (
		content: AssistantMessage["content"],
		end = false,
	) => {
		// Text keeps its identity when a truncated answer drops reasoning and calls.
		const indices = { text: 0, thinking: 0 };
		return content.flatMap((block) =>
			projectBlock(
				block.type === "toolCall" ? -1 : indices[block.type]++,
				block,
				end,
			),
		);
	};
	const startStep = (): Record<string, unknown>[] => {
		messageId++;
		blocks.clear();
		streaming = true;
		return [{ type: "start-step" }];
	};
	return (view) => {
		const live = liveState(view);
		const frames: Record<string, unknown>[] = [];
		const failureKeys = [
			live.runFailure && `run:${live.runFailure.taskId}`,
			live.compactionFailure && `compaction:${live.compactionFailure.taskId}`,
		];
		const initial = first;
		if (initial) {
			// The snapshot frame carries what is already settled; only the partial streams on.
			first = false;
			frames.push(...piEventFrames(view, display));
			lastEntry = view.entries.at(-1)?.id ?? view.before ?? -Infinity;
			for (const tool of live.tools ?? [])
				if (tool.status === "done") outputs.add(tool.callId);
			for (const key of failureKeys) if (key) failures.add(key);
		}
		for (const entry of view.entries) {
			if (entry.id <= lastEntry) continue;
			lastEntry = entry.id;
			const answers = (entry.model ?? []).filter(
				(message) => message.role === "assistant",
			);
			if (!answers.length) continue;
			if (!streaming) frames.push(...startStep());
			for (const message of answers)
				frames.push(...projectContent(message.content, true));
			frames.push({ type: "finish-step" });
			streaming = false;
		}
		const partial = live.generation?.message as AssistantMessage | undefined;
		if (partial) {
			const key = `${partial.timestamp}:${live.generation?.attempt ?? 0}`;
			if (key !== partialKey) {
				// A partial already in the first value continues the snapshot's step.
				if (initial) streaming = true;
				else frames.push(...startStep());
				partialKey = key;
			}
			if (streaming) frames.push(...projectContent(partial.content));
		}
		for (const tool of live.tools ?? []) {
			if (tool.status !== "done" || tool.entry === undefined) continue;
			if (outputs.has(tool.callId)) continue;
			const entry = view.entries.find((item) => item.id === tool.entry);
			if (!entry) continue;
			outputs.add(tool.callId);
			frames.push({
				type: "tool-output-available",
				toolCallId: tool.callId,
				output: entry.model,
			});
		}
		for (const [index, key] of failureKeys.entries()) {
			if (!key || failures.has(key)) continue;
			failures.add(key);
			const failure =
				index === 0
					? (live.runFailure?.detail ?? live.runFailure?.reason)
					: live.compactionFailure?.error;
			frames.push({ type: "error", errorText: failure });
		}
		return frames;
	};
}
