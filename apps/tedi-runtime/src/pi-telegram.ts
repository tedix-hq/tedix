import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	digest,
	type AcceptedServiceOperation,
	type ParentServiceAdmissionHost,
	type ParentServiceClaim,
	type ParentServiceOperation,
} from "./pi-parent-service-admission";
import { createTelegramAdapter } from "@chat-adapter/telegram";
import {
	Chat,
	ConsoleLogger,
	ThreadImpl,
	type Author,
	type Message,
	type MessageContext,
	type SerializedThread,
	type Thread,
} from "chat";
import {
	createChatSdkState,
	ChatSdkStateAgent,
	type ChatSdkStateParent,
} from "agents/chat-sdk";
import type { Agent, FiberRecoveryContext, FiberRecoveryResult } from "agents";
import {
	decideTelegramTurn,
	type TelegramTurnPolicyConfig,
} from "./telegram-turn-policy";
import type { SurfaceTrust } from "./turn-trust";

export const TelegramStateAgent = class ThinkMessengerStateAgent extends ChatSdkStateAgent {};

const FIBER = "tedix:pi:telegram-reply";
export interface TelegramTurn {
	operationId: string;
	sessionKey: string;
	text: string;
	metadata: Record<string, unknown>;
	/** Decided by `decideTelegramTurn` from the tedi's channel policy. */
	trust: SurfaceTrust;
}
interface ReplyRecord extends AcceptedServiceOperation {
	version: 1;
	turn: TelegramTurn;
	thread: SerializedThread;
	stage: "accepted" | "answered" | "sending" | "completed" | "uncertain";
	chunks?: string[];
	nextChunk: number;
	messageIds: string[];
	error?: string;
}
interface TelegramHost extends ChatSdkStateParent, ParentServiceAdmissionHost {
	storage: DurableObjectStorage;
	/** Current `channels.telegram` policy; read per message so edits apply live. */
	turnPolicy?(): TelegramTurnPolicyConfig | null;
	startFiber: Agent["startFiber"];
	resolveFiber: Agent["resolveFiber"];
	/** Must use operationId as native Pi submission id and return its owned answer. */
	runTurn(
		turn: TelegramTurn,
		onDelta?: (text: string) => void,
	): Promise<string>;
}
export interface PiTelegramOptions {
	token: string;
	userName: string;
	secretToken: string;
	ownerLocal?: boolean;
}

function label(author: Author): string {
	return (
		author.userName ? `@${author.userName}` : author.fullName || author.userId
	)
		.replace(/[\r\n:]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
}
function split(text: string): string[] {
	const chunks: string[] = [];
	let remaining = text;
	while (remaining.length > 3500) {
		let boundary = remaining.lastIndexOf("\n", 3500);
		if (boundary < 1750) boundary = remaining.lastIndexOf(" ", 3500);
		if (boundary < 1750) {
			boundary = 3500;
			const lastUnit = remaining.charCodeAt(boundary - 1);
			if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) boundary--;
		}
		chunks.push(remaining.slice(0, boundary));
		remaining = remaining.slice(boundary);
	}
	if (remaining.trim()) chunks.push(remaining);
	return chunks;
}

export class PiTelegram {
	private readonly adapter;
	private readonly state;
	private readonly chat;
	private readonly userName: string;
	private readonly ownerLocal: boolean;
	constructor(
		private readonly host: TelegramHost,
		options: PiTelegramOptions,
	) {
		this.userName = options.userName;
		this.ownerLocal = options.ownerLocal === true;
		if (!options.secretToken)
			throw new Error("Telegram webhook secret is required");
		// The SDK can log provider exceptions containing credential-bearing URLs.
		const logger = this.ownerLocal ? new ConsoleLogger("silent") : undefined;
		this.adapter = createTelegramAdapter({
			botToken: options.token,
			userName: options.userName,
			secretToken: options.secretToken,
			mode: "webhook",
			logger,
		});
		this.state = createChatSdkState({
			parent: host,
			agent: TelegramStateAgent,
			lockHeartbeat: true,
			keyShard: (key) =>
				key.startsWith("dedupe:telegram:")
					? `telegram:${key.slice(16).split(":")[0]}`
					: undefined,
		});
		this.chat = new Chat({
			userName: options.userName,
			adapters: { telegram: this.adapter },
			state: this.state,
			logger,
			concurrency: {
				strategy: "burst",
				debounceMs: 600,
				queueEntryTtlMs: 1_800_000,
			},
		});
		this.chat.onDirectMessage((thread, message, _channel, context) =>
			this.message(thread, message, "direct-message", context),
		);
		this.chat.onNewMention(async (thread, message, context) => {
			await this.host.assertRuntimeActive();
			await thread.subscribe();
			await this.message(thread, message, "mention", context);
		});
		this.chat.onSubscribedMessage((thread, message, context) =>
			this.message(
				thread,
				message,
				this.mentionsBot(message) ||
					context?.skipped.some((entry) => this.mentionsBot(entry))
					? "mention"
					: "subscribed-message",
				context,
			),
		);
		this.chat.onNewMessage(/[\s\S]*/, async (thread, message, context) => {
			if (!context?.skipped.some((entry) => this.mentionsBot(entry))) return;
			await this.host.assertRuntimeActive();
			await thread.subscribe();
			await this.message(thread, message, "mention", context);
		});
		this.chat.onAction(async (event) => {
			if (!event.thread) return;
			const details = [
				`Action selected: ${event.actionId}`,
				event.value ? `Value: ${event.value}` : "",
				event.messageId ? `Source message: ${event.messageId}` : "",
			]
				.filter(Boolean)
				.join("\n");
			await this.accept(
				event.thread,
				event.user,
				"action",
				`${event.messageId}:${event.actionId}:${event.user.userId}:${event.value ?? ""}`,
				details,
			);
		});
	}

	private mentionsBot(message: Message): boolean {
		if (message.isMention) return true;
		const escape = (value: string) =>
			value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		if (new RegExp(`@${escape(this.userName)}\\b`, "i").test(message.text))
			return true;
		const id = this.adapter.botUserId;
		return (
			!!id &&
			new RegExp(`(?:@${escape(id)}\\b|<@!?${escape(id)}>)`, "i").test(
				message.text,
			)
		);
	}

	async handleRequest(request: Request): Promise<Response> {
		await this.host.assertRuntimeActive();
		if (request.method !== "POST")
			return Promise.resolve(
				new Response("Method Not Allowed", { status: 405 }),
			);
		// Do not pass waitUntil: respond only after the durable handler has settled.
		try {
			return await this.chat.webhooks.telegram(request);
		} catch (error) {
			if (!this.ownerLocal) throw error;
			console.warn("[tedi.pi.telegram.webhook_failed]");
			return new Response("Telegram webhook failed", { status: 502 });
		}
	}

	private async initializeChat(): Promise<void> {
		try {
			await this.chat.initialize();
		} catch (error) {
			if (!this.ownerLocal) throw error;
			throw new Error("Telegram initialization failed");
		}
	}

	/** Closes the durable-input-before-fiber crash window on every DO wake. */
	async recoverPending(): Promise<void> {
		const prefix = "tedix:pi:telegram:reply:";
		let startAfter: string | undefined;
		for (;;) {
			const records = await this.host.storage.list<ReplyRecord>({
				prefix,
				limit: 100,
				...(startAfter ? { startAfter } : {}),
			});
			for (const [key, record] of records) {
				startAfter = key;
				if (record.stage === "completed" || record.stage === "uncertain")
					continue;
				if (this.fullyAcknowledged(record)) {
					await this.execute(record.turn.operationId);
					continue;
				}
				await this.host.assertRuntimeActive();
				await this.initializeChat();
				await this.assertRecord(record);
				const lock = await this.state.acquireLock(record.thread.id, 30_000);
				if (!lock) continue;
				try {
					await this.execute(record.turn.operationId);
				} finally {
					await this.state.releaseLock(lock);
				}
			}
			if (records.size < 100) break;
		}
	}

	private key(operationId: string): string {
		return `tedix:pi:telegram:reply:${operationId}`;
	}
	private async message(
		thread: Thread<unknown>,
		message: Message,
		kind: string,
		context?: MessageContext,
	): Promise<void> {
		const messages = [...(context?.skipped ?? []), message];
		const text = messages
			.map((entry) => {
				const speaker = thread.isDM ? "" : `${label(entry.author)}: `;
				const attachments = entry.attachments
					.map(
						(file) =>
							`${file.name || file.type}${file.url ? ` (${file.url})` : ""}`,
					)
					.join("\n");
				return `${speaker}${entry.text}${attachments ? `\nAttachments:\n${attachments}` : ""}`;
			})
			.join("\n");
		await this.accept(thread, message.author, kind, message.id, text);
	}

	private async accept(
		thread: Thread<unknown>,
		author: Author,
		kind: string,
		messageId: string,
		text: string,
	): Promise<void> {
		if (author.isMe) return;
		const decision = decideTelegramTurn(this.host.turnPolicy?.() ?? null, {
			isDM: thread.isDM,
			channelId: thread.channelId,
			author,
			mentioned: kind !== "subscribed-message",
		});
		if (!decision.accept) {
			console.log({
				event: "tedi.telegram.dropped",
				reason: decision.reason,
				threadId: thread.id,
				messageId,
			});
			return;
		}
		const threadId = thread.id;
		const operationId = `telegram:${threadId}:${messageId}`;
		const key = this.key(operationId);
		let record = await this.host.storage.get<ReplyRecord>(key);
		{
			const serialized = thread.toJSON();
			const providerThreadId = threadId;
			const sessionKey = `telegram:${providerThreadId}`;
			const metadata = {
				surface: "messenger",
				provider: "telegram",
				messengerId: "telegram",
				kind,
				sessionKey,
				thread: {
					id: threadId,
					providerThreadId,
					channelId: thread.channelId,
					isDirectMessage: thread.isDM,
				},
				principal: {
					id: author.userId,
					userName: author.userName,
					fullName: author.fullName,
					isBot: author.isBot,
				},
			};
			const candidate = {
				version: 1 as const,
				turn: {
					operationId,
					sessionKey,
					text:
						kind === "action" && !thread.isDM
							? `${label(author)}: ${text}`
							: text,
					metadata,
					trust: decision.trust,
				},
				thread: serialized,
				stage: "accepted" as const,
				nextChunk: 0,
				messageIds: [],
			};
			const input = { turn: candidate.turn, thread: candidate.thread };
			const operation: ParentServiceOperation = {
				operationId,
				kind: "telegram",
				sessionKey,
				input,
				requestHash: await digest(input),
			};
			if (record) {
				if (JSON.stringify(record.operation) !== JSON.stringify(operation))
					throw new Error("Telegram accepted input changed");
			} else {
				record = {
					...candidate,
					operation,
					claim: await this.host.admitAccepted(operation),
				};
				await this.assertRecord(record);
				const admitted = record;
				record = await this.host.storage.transaction(async (transaction) => {
					const current = await transaction.get<ReplyRecord>(key);
					if (current) {
						if (JSON.stringify(current.operation) !== JSON.stringify(operation))
							throw new Error("Telegram accepted input changed");
						return current;
					}
					await transaction.put(key, admitted);
					return admitted;
				});
			}
		}
		if (record.stage === "completed" || record.stage === "uncertain") return;
		if (this.fullyAcknowledged(record)) {
			await this.execute(operationId);
			return;
		}
		await this.assertRecord(record);
		await this.host.startFiber(
			FIBER,
			async (fiber) => {
				fiber.stash({ operationId });
				await this.execute(operationId, thread);
			},
			{
				idempotencyKey: operationId,
				metadata: { operationId },
				waitForCompletion: true,
			},
		);
	}

	private fullyAcknowledged(record: ReplyRecord): boolean {
		return (
			record.stage === "answered" &&
			Array.isArray(record.chunks) &&
			record.chunks.length > 0 &&
			Array.isArray(record.messageIds) &&
			record.nextChunk === record.chunks.length &&
			record.messageIds.length === record.chunks.length &&
			record.messageIds.every(
				(id) => typeof id === "string" && Boolean(id.trim()),
			)
		);
	}

	private async assertRecord(
		record: ReplyRecord,
		receiptOnly = false,
	): Promise<void> {
		if (!record.operation || !("claim" in record))
			throw new Error("Telegram original admission is missing");
		const input = { turn: record.turn, thread: record.thread };
		if (
			record.operation.operationId !== record.turn.operationId ||
			record.operation.kind !== "telegram" ||
			record.operation.sessionKey !== record.turn.sessionKey ||
			JSON.stringify(record.operation.input) !== JSON.stringify(input) ||
			record.operation.requestHash !== (await digest(input))
		)
			throw new Error("Telegram original admission input changed");
		await this.host.assertOriginal(record.operation, record.claim);
		if (!receiptOnly)
			await this.host.assertActive(record.operation, record.claim);
	}

	private async execute(
		operationId: string,
		liveThread?: Thread<unknown>,
	): Promise<void> {
		const key = this.key(operationId);
		const record = await this.host.storage.get<ReplyRecord>(key);
		if (!record) throw new Error("Telegram durable reply record is missing");
		if (record.stage === "completed" || record.stage === "uncertain") return;
		await this.assertRecord(record, this.fullyAcknowledged(record));
		if (record.stage === "sending") {
			record.stage = "uncertain";
			record.error =
				"Telegram send acknowledgment was lost; automatic replay is fenced";
			await this.host.storage.put(key, record);
			console.error("[tedi.pi.telegram.delivery_uncertain]", {
				operationId,
				chunk: record.nextChunk,
			});
			return;
		}
		const thread =
			liveThread ?? ThreadImpl.fromJSON(record.thread, this.adapter);
		if (record.stage === "accepted") {
			await this.assertRecord(record);
			await thread.startTyping().catch((error) =>
				console.warn("[tedi.pi.telegram.typing_failed]", {
					exception: exceptionTopology(error),
				}),
			);
			await this.assertRecord(record);
			const answer = await this.host.runTurn(record.turn);
			await this.assertRecord(record);
			record.chunks = split(
				answer.trim() ||
					"I couldn't produce a text response. Please try again.",
			);
			record.stage = "answered";
			await this.host.storage.put(key, record);
		}

		for (; record.nextChunk < (record.chunks?.length ?? 0);) {
			const chunk = record.chunks?.[record.nextChunk];
			if (chunk === undefined) throw new Error("Telegram reply chunk missing");
			await this.assertRecord(record);
			record.stage = "sending";
			await this.host.storage.put(key, record);
			try {
				await this.assertRecord(record);
				const sent = await thread.post({ markdown: chunk });
				if (!("id" in sent) || typeof sent.id !== "string" || !sent.id.trim())
					throw new Error("Telegram send lacks acknowledgment id");
				await this.assertRecord(record, true);
				record.messageIds.push(sent.id);
				record.nextChunk++;
				record.stage = "answered";
				await this.host.storage.put(key, record);
			} catch (error) {
				// Even a network rejection can occur after Telegram accepted the send.
				const failure = this.ownerLocal
					? new Error("Telegram delivery failed")
					: error;
				record.stage = "uncertain";
				record.error =
					failure instanceof Error ? failure.message : String(failure);
				await this.host.storage.put(key, record);
				throw failure;
			}
		}
		await this.assertRecord(record, true);
		await this.host.completeOriginal(record.operation, record.claim, {
			terminal: "completed",
			receiptHash: await digest({
				operationId,
				messageIds: record.messageIds,
				nextChunk: record.nextChunk,
			}),
		});
		record.stage = "completed";
		await this.host.storage.put(key, record);
	}

	async onFiberRecovered(
		context: FiberRecoveryContext,
	): Promise<FiberRecoveryResult | undefined> {
		if (context.name !== FIBER) return undefined;
		const operationId =
			context.metadata?.operationId ??
			(context.snapshot as { operationId?: string } | null)?.operationId;
		if (typeof operationId !== "string")
			return {
				status: "error",
				error: "Telegram recovery operation id missing",
			};
		const record = await this.host.storage.get<ReplyRecord>(
			this.key(operationId),
		);
		if (!record)
			return { status: "error", error: "Telegram recovery record missing" };
		if (record.stage === "completed")
			return { status: "completed", snapshot: { operationId } };
		if (record.stage === "uncertain")
			return {
				status: "interrupted",
				reason: record.error,
				snapshot: { operationId },
			};
		if (this.fullyAcknowledged(record)) {
			await this.execute(operationId);
			return { status: "completed", snapshot: { operationId } };
		}
		await this.host.assertRuntimeActive();
		await this.initializeChat();
		await this.assertRecord(record);
		const lock = await this.state.acquireLock(record.thread.id, 30_000);
		if (!lock) throw new Error("Telegram recovery thread lock busy");
		try {
			await this.execute(operationId);
			const terminal = await this.host.storage.get<ReplyRecord>(
				this.key(operationId),
			);
			return terminal?.stage === "uncertain"
				? {
						status: "interrupted",
						reason: terminal.error,
						snapshot: { operationId },
					}
				: terminal?.stage === "completed"
					? { status: "completed", snapshot: { operationId } }
					: { status: "error", error: "Telegram delivery is not terminal" };
		} finally {
			await this.state.releaseLock(lock);
		}
	}
}

/** Consume the existing streamChatTurn SSE contract without selecting latest history. */
export async function consumeTelegramTurnStream(
	response: Response,
	onDelta?: (text: string) => void,
): Promise<string> {
	if (!response.ok || !response.body)
		throw new Error(`Telegram turn stream unavailable (${response.status})`);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	let answer: string | undefined;
	const frame = (block: string) => {
		const data = block
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n");
		if (!data) return;
		let event: {
			kind?: string;
			text?: string;
			message?: string;
		};
		try {
			event = JSON.parse(data);
		} catch {
			throw new Error("Telegram turn stream frame malformed");
		}
		if (event.kind === "error")
			throw new Error(event.message ?? "Telegram turn failed");
		if (event.kind === "delta" && typeof event.text === "string")
			onDelta?.(event.text);
		if (event.kind === "done" && typeof event.text === "string")
			answer = event.text;
	};
	try {
		for (;;) {
			const next = await reader.read();
			pending += decoder
				.decode(next.value, { stream: !next.done })
				.replace(/\r\n/g, "\n");
			let boundary: number;
			while ((boundary = pending.indexOf("\n\n")) >= 0) {
				frame(pending.slice(0, boundary));
				pending = pending.slice(boundary + 2);
			}
			if (next.done) break;
		}
		if (pending.trim()) frame(pending);
		if (answer === undefined)
			throw new Error("Telegram turn ended without owned terminal answer");
		return answer;
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	} finally {
		reader.releaseLock();
	}
}
