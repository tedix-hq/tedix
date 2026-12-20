import { base64Bytes } from "./base64-bytes";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type SessionMessage, type SessionMessagePart } from "agents/sessions";
import {
	type ConversationView,
	type LiveState,
	type SubmissionRecord,
	type EntryRecord,
} from "@earendil-works/pi-durable";
import { entrySessionMessage } from "./pi-session-messages";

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

/** URL/private image contribution retained as an app-owned native context token.
 * The governed SDK bridge expands it without Worker network fetches. Pi's image
 * base64 field never carries a URL. Descriptors survive future turns/eviction. */
export class PiImageBridge {
	constructor(
		private readonly storage: Pick<DurableObjectStorage, "get" | "put">,
		private readonly bucket: Pick<R2Bucket, "get">,
		private readonly owner: () => { tediId: string; orgId: string },
	) {}
	private ownership(): { tediId: string; orgId: string } {
		const owner = this.owner();
		if (!owner.tediId || !owner.orgId)
			throw new Error("Pi image projection has no authenticated owner");
		return owner;
	}
	async project(
		message: string | SessionMessage,
	): Promise<string | SessionMessage> {
		if (typeof message === "string") {
			if (message.includes("[tedix-image:"))
				throw new Error("Reserved native image token in caller input");
			return message;
		}
		const parts: SessionMessagePart[] = [];
		for (let index = 0; index < message.parts.length; index++) {
			const part = message.parts[index]!;
			if (part.type === "text" && part.text?.includes("[tedix-image:"))
				throw new Error("Reserved native image token in caller input");
			if (part.type !== "file" || !part.url || part.url.startsWith("data:")) {
				parts.push(part);
				continue;
			}
			if (message.role !== "user" || !part.mediaType?.startsWith("image/"))
				throw new Error("Unsupported native URL media contribution");
			const owner = this.ownership();
			const parsed = new URL(part.url);
			if (
				!["https:", "http:", "tedix-r2:"].includes(parsed.protocol) ||
				part.url.length > 8192 ||
				parsed.username ||
				parsed.password
			)
				throw new Error("Invalid native image URL");
			const descriptor = {
				...owner,
				// Hashed into the token: stays false so stored tokens keep matching.
				legacy: false,
				messageId: message.id,
				partIndex: index,
				url: part.url,
				mediaType: part.mediaType,
				filename: part.filename ?? "",
			};
			const digest = await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(JSON.stringify(descriptor)),
			);
			const token = Array.from(new Uint8Array(digest), (byte) =>
				byte.toString(16).padStart(2, "0"),
			).join("");
			const key = `pi-image-projection:v1:${token}`;
			const existing = await this.storage.get<typeof descriptor>(key);
			if (existing && JSON.stringify(existing) !== JSON.stringify(descriptor))
				throw new Error("Native image descriptor conflict");
			if (!existing) await this.storage.put(key, descriptor);
			parts.push({ type: "text", text: `[tedix-image:${token}]` });
		}
		return { ...message, parts };
	}
	async expand(
		prompt: import("@ai-sdk/provider").LanguageModelV2Prompt,
		currentImageUrls?: readonly string[],
	): Promise<void> {
		const current = new Set(currentImageUrls ?? []);
		const latestUser = prompt.findLastIndex(
			(message) => message.role === "user",
		);
		for (const [messageIndex, message] of prompt.entries()) {
			if (message.role !== "user") continue;
			for (let index = 0; index < message.content.length; index++) {
				const part = message.content[index];
				if (part?.type !== "text") continue;
				const match = /^\[tedix-image:([a-f0-9]{64})\]$/.exec(part.text);
				if (!match) continue;
				const descriptor = await this.storage.get<{
					tediId: string;
					orgId: string;
					messageId: string;
					partIndex: number;
					url: string;
					mediaType: string;
					filename: string;
					legacy?: boolean;
				}>(`pi-image-projection:v1:${match[1]}`);
				const owner = this.ownership();
				if (
					!descriptor ||
					descriptor.tediId !== owner.tediId ||
					descriptor.orgId !== owner.orgId
				)
					throw new Error("Native image descriptor ownership mismatch");
				const url = new URL(descriptor.url);
				// Native workflow attachments are scoped to the current admitted turn.
				// Images imported from Think history (stored before Pi) keep their original model media semantics.
				if (
					currentImageUrls !== undefined &&
					url.protocol === "tedix-r2:" &&
					descriptor.legacy !== true
				) {
					const name = descriptor.filename || "image";
					if (!current.has(descriptor.url)) {
						message.content[index] = {
							type: "text",
							text: `[image from an earlier turn: ${name}; not attached to this turn]`,
						};
						continue;
					}
					if (messageIndex !== latestUser) {
						message.content[index] = {
							type: "text",
							text: `[same attached image: ${name}]`,
						};
						continue;
					}
				}
				let data: Uint8Array | URL = url;
				if (url.protocol === "tedix-r2:") {
					if (url.hostname !== "workflow-image")
						throw new Error("Unknown private image capability");
					const key = decodeURIComponent(url.pathname.slice(1));
					const sha256 = url.searchParams.get("sha256");
					const prefix = `__runtime/workflow-images/${encodeURIComponent(owner.tediId)}/`;
					if (
						!key.startsWith(prefix) ||
						!sha256 ||
						!/^[a-f0-9]{64}$/.test(sha256)
					)
						throw new Error(
							"workflow_image_invalid: Foreign private image capability",
						);
					const suffix = key.slice(prefix.length),
						slash = suffix.indexOf("/");
					if (slash < 1 || suffix.slice(slash + 1) !== `${sha256}.json`)
						throw new Error("Malformed private image capability");
					const runId = decodeURIComponent(suffix.slice(0, slash));
					if (encodeURIComponent(runId) !== suffix.slice(0, slash))
						throw new Error("Noncanonical private image owner");
					const object = await this.bucket.get(key);
					if (
						!object ||
						object.size > Math.ceil((5 * 1024 * 1024) / 3) * 4 + 2048
					)
						throw new Error(
							"workflow_image_missing: Private image missing or oversized",
						);
					const body = await object.text();
					const actual = Array.from(
						new Uint8Array(
							await crypto.subtle.digest(
								"SHA-256",
								new TextEncoder().encode(body),
							),
						),
						(byte) => byte.toString(16).padStart(2, "0"),
					).join("");
					if (actual !== sha256)
						throw new Error("Private image integrity mismatch");
					const image = JSON.parse(body) as {
						kind: string;
						data: string;
						mediaType: string;
						fileName: string;
					};
					if (
						image.mediaType !== descriptor.mediaType ||
						typeof image.fileName !== "string" ||
						image.fileName.length > 512 ||
						typeof image.data !== "string" ||
						![
							"image/png",
							"image/jpeg",
							"image/jpg",
							"image/webp",
							"image/gif",
						].includes(image.mediaType)
					)
						throw new Error("Private image metadata mismatch");
					if (descriptor.filename && descriptor.filename !== image.fileName)
						throw new Error("Private image filename mismatch");
					if (image.kind === "base64") {
						if (
							!image.data ||
							image.data.length % 4 ||
							!/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) ||
							image.data.length > Math.ceil((5 * 1024 * 1024) / 3) * 4
						)
							throw new Error("Invalid private image bytes");
						data = base64Bytes(image.data);
						if (data.byteLength > 5 * 1024 * 1024)
							throw new Error("Private image exceeds byte allowance");
					} else if (image.kind === "url") {
						data = new URL(image.data);
						if (
							!["https:", "http:"].includes(data.protocol) ||
							image.data.length > 8192 ||
							data.username ||
							data.password
						)
							throw new Error("Invalid private image URL payload");
					} else throw new Error("Invalid private image encoding");
				} else if (
					!["https:", "http:"].includes(url.protocol) ||
					url.username ||
					url.password
				)
					throw new Error("Invalid projected image URL");
				message.content[index] = {
					type: "file",
					mediaType: descriptor.mediaType,
					data,
				};
			}
		}
	}
}
