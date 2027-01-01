import type { Message } from "@earendil-works/pi-ai";
import {
	type ChatImportConfirmInput,
	type ChatImportFile,
	type ChatImportHomeCopy,
	type ChatImportMessage,
	type ChatImportProvider,
	type ChatImportRefreshInput,
	type ChatImportRefreshOutcome,
	chatImportProviderName,
	HOME_CHAT_PROVIDER,
	type SavedChatImport,
	type SavedChatImportMessage,
} from "@tedix/api-contract/schemas/chat-import";
import type { WorkspaceChatAttachment } from "@tedix/api-contract/schemas/workspace-files";
import { chatImportDigest } from "@tedix/api-contract/utils/chat-import-refresh";
import {
	resolveAttachments,
	workspaceChatUpload,
	workspaceImageAttachment,
	type WorkspaceImageAttachment,
	type WorkspaceUserMessage,
} from "./attachments";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import type { WireEvent, WireEventBody } from "./wire-events";

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly events: SqlEventLedger;
	bindScope(scope: WorkspaceScope): void;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
	hasConversation(scope: WorkspaceScope, conversationId: string): boolean;
	announceConversation(event: WireEvent): void;
	conversationTediId(conversationId: string): string | null;
	dataPort(
		scope: WorkspaceScope,
		actorKind: "user",
	): Parameters<typeof resolveAttachments>[0];
	markPersonChats(userIds: readonly string[]): void;
	flushPersonChatsSoon(): void;
}

type ImportRow = {
	conversation_id: string;
	thread_id: string;
	import_id: string;
	environment_id: string | null;
	provider: ChatImportProvider;
	number: number;
	messages: string;
};

/** A saved message with the turn that shows it, which stays in the store. */
type StoredMessage = SavedChatImportMessage & { turnId: string };

type ResolvedFiles = {
	attachments: WorkspaceChatAttachment[];
	images: WorkspaceImageAttachment[];
	context: string;
};

/** A message ready to store: its chosen files are read and its text is final. */
type PreparedMessage = Pick<ChatImportMessage, "role" | "sender" | "at"> & {
	turnId: string;
	text: string;
	files?: ResolvedFiles;
	/** Set on the first and last message of a part. */
	started?: Partial<Extract<WireEventBody, { type: "turn.started" }>>;
};

const NO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

class FileUnavailableError extends Error {}

const chosen = (files: ChatImportFile[] = []) =>
	files.filter((file) => file.outputId);

/** The text a chat shows, naming each file that did not come with it. */
function shownText({ text, files = [] }: ChatImportMessage) {
	return [
		text,
		...files
			.filter((file) => !file.outputId || !text.trim())
			.map(({ name, outputId }) =>
				outputId ? `[File: ${name}]` : `[File not included: ${name}]`,
			),
	]
		.filter((part) => part.trim())
		.join("\n\n");
}

/** When the first and last of `messages` were written, if the source says. */
function writtenSpan(messages: readonly Pick<ChatImportMessage, "at">[]) {
	const times = messages.flatMap(({ at }) =>
		at ? [Math.min(Date.parse(at), Date.now())] : [],
	);
	return times.length
		? {
				first: new Date(Math.min(...times)).toISOString(),
				last: new Date(Math.max(...times)).toISOString(),
			}
		: null;
}

/** Saves chosen conversations from other apps, and later exports of them. */
export function createWorkspaceChatImports(host: Host) {
	async function readFiles(
		scope: WorkspaceScope,
		userId: string,
		files: ChatImportFile[],
	): Promise<ResolvedFiles | undefined> {
		if (!files.length) return;
		try {
			return await resolveAttachments(
				host.dataPort(scope, "user"),
				files.map(({ outputId }) => ({ outputId, chatOnly: true })),
				(file, canReadChatUpload) =>
					workspaceImageAttachment(
						host.env.SKILL_ARTIFACTS,
						scope,
						file,
						canReadChatUpload,
					),
				async (resourceId) => {
					const upload = await workspaceChatUpload(
						host.env.SKILL_ARTIFACTS,
						scope,
						resourceId,
					);
					return upload?.createdByKind === "user" &&
						upload.createdById === userId
						? upload
						: null;
				},
			);
		} catch (error) {
			throw new FileUnavailableError("A chosen file cannot be read", {
				cause: error,
			});
		}
	}

	async function prepare(
		scope: WorkspaceScope,
		userId: string,
		messages: ChatImportMessage[],
	) {
		const prepared: PreparedMessage[] = [];
		const saved: StoredMessage[] = [];
		for (const message of messages) {
			const { role, sender, source, text, at } = message;
			const files = chosen(message.files);
			const turnId = crypto.randomUUID();
			prepared.push({
				turnId,
				role,
				...(sender ? { sender } : {}),
				...(at ? { at } : {}),
				text: shownText(message),
				files: await readFiles(scope, userId, files),
			});
			saved.push({
				...source,
				turnId,
				role,
				digest: await chatImportDigest(text),
				size: text.length,
				...(files.length ? { files: files.map(({ id }) => id) } : {}),
			});
		}
		return { prepared, saved };
	}

	/**
	 * Appends finished messages. Runs inside the caller's transaction. A note
	 * tells the model what it cannot see, and keeps a history that opens in the
	 * middle of a reply in the order models accept.
	 */
	function appendMessages(
		conversationId: string,
		userId: string,
		provider: ChatImportProvider,
		messages: PreparedMessage[],
		{
			note,
			broadcast,
			forModel = true,
		}: { note?: string; broadcast: boolean; forModel?: boolean },
	) {
		const now = Date.now();
		for (const [index, message] of messages.entries()) {
			const { turnId, role, sender, text, files, started } = message;
			// The time it was first written, so the chat is dated like its source.
			const timestamp = message.at
				? Math.min(Date.parse(message.at), now)
				: now - messages.length + index;
			const at = new Date(timestamp).toISOString();
			const append = (body: WireEventBody) =>
				host.events.append(conversationId, body, { broadcast, at });
			const { seq } = append({
				type: "turn.started",
				turnId,
				text: role === "user" ? text : "",
				importedFrom: provider,
				...(sender ? { importedSender: sender } : {}),
				...(files ? { attachments: files.attachments } : {}),
				...started,
				authorId: userId,
				authorKind: "person",
				respondingTediId: null,
			});
			const reply = role === "assistant" ? text : null;
			if (reply !== null)
				append({
					type: "assistant.done",
					turnId,
					messageId: turnId,
					text: reply,
				});
			append({ type: "turn.finished", turnId, status: "done", durationMs: 0 });
			host.store.run(
				"INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, text, first_seq) VALUES (?, ?, ?, ?, 'finished', ?, 'user', ?, ?)",
				turnId,
				conversationId,
				at,
				at,
				userId,
				reply,
				seq,
			);
			if (!forModel) continue;
			const appendForModel = (
				value: Message | (WorkspaceUserMessage & { role: "user" }),
			) =>
				host.store.run(
					"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES (?, ?, ?, ?)",
					conversationId,
					turnId,
					at,
					JSON.stringify(value),
				);
			if (index === 0 && note)
				appendForModel({ role: "user", content: note, timestamp });
			const images = files?.images.length
				? { imageAttachments: files.images }
				: {};
			if (role === "user") {
				appendForModel({
					role,
					content: `${sender === "agent" ? "[Message from another agent]\n" : sender === "system" ? "[Automatic message, not written by a person]\n" : ""}${text}${files?.context ?? ""}`,
					timestamp,
					...images,
				});
				continue;
			}
			appendForModel({
				role,
				content: [{ type: "text", text }],
				timestamp,
				api: "openai-completions",
				provider: "tedix-chat-import",
				model: chatImportProviderName(provider),
				stopReason: "stop",
				usage: NO_USAGE,
			});
			if (files)
				appendForModel({
					role: "user",
					content: `[Files sent with the reply above]${files.context}`,
					timestamp,
					...images,
				});
		}
	}

	/** The start of an imported message, to say which one a file belongs to. */
	function excerpt(turnId: string) {
		const [event] = [
			...host.events.ofTurn(turnId, "assistant.done"),
			...host.events.ofTurn(turnId, "turn.started"),
		];
		const text =
			event && "text" in event ? String(event.text).split("\n")[0]! : "";
		return text.length > 80 ? `${text.slice(0, 79).trimEnd()}…` : text;
	}

	/** Lets the last imported message of a part lead to the part after it. */
	function linkNextPart(
		scope: WorkspaceScope,
		conversationId: string,
		nextConversationId: string,
	) {
		host.store.run(
			`UPDATE events SET body = json_set(body, '$.importNextPart', json(?)) WHERE seq = (
				SELECT MAX(seq) FROM events WHERE conversation_id = ? AND type = 'turn.started'
				AND json_extract(body, '$.importedFrom') IS NOT NULL)`,
			JSON.stringify({
				workspaceId: scope.workspaceId,
				conversationId: nextConversationId,
			}),
			conversationId,
		);
	}

	/**
	 * Whether a request was saved before, so a retry is safe. A conversation sent
	 * in several requests is filled in order.
	 */
	function isSaved(
		scope: WorkspaceScope,
		{ importId, section }: ChatImportConfirmInput,
	) {
		const exists = host.hasConversation(scope, importId);
		if (!section) return exists;
		const saved = exists
			? (host.store.exec<{ saved: number }>(
					"SELECT COUNT(*) AS saved FROM turns WHERE conversation_id = ?",
					importId,
				)[0]?.saved ?? 0)
			: 0;
		if (saved < section.before || (!exists && section.number !== 1))
			throw new Error("An earlier part of this import is missing.");
		return saved > section.before;
	}

	async function importExternalConversation(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportConfirmInput,
	): Promise<boolean | "already_imported" | "file_unavailable"> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			if (!(await host.onlyOpenableBy(scope, userId))) return false;
			host.bindScope(scope);
			const { importId, transcript, part, section, separate } = input;
			if (isSaved(scope, input)) return true;
			const { provider, title, thread, messages } = transcript;
			const ready = await prepareOrRefuse(scope, userId, messages);
			if (!ready) return "file_unavailable";
			const { prepared, saved } = ready;
			const group = part?.firstImportId ?? importId;
			const importedSideChat = thread?.side || (part?.number ?? 1) > 1;
			if (importedSideChat || part)
				prepared[0]!.started = {
					...(importedSideChat ? { importedSideChat: true } : {}),
					...(part && {
						importPart: {
							number: part.number,
							count: part.count,
							workspaceId: scope.workspaceId,
							...(part.previousImportId
								? { previousConversationId: part.previousImportId }
								: {}),
						},
					}),
				};
			const source = chatImportProviderName(provider);
			// Reading files yields, so what another request saved is checked here.
			const event = host.ctx.storage.transactionSync(() => {
				if (isSaved(scope, input)) return "saved";
				if (
					thread &&
					!separate &&
					host.store.exec(
						"SELECT 1 FROM chat_imports WHERE thread_id = ? AND import_id != ? LIMIT 1",
						thread.threadId,
						group,
					).length
				)
					return "already_imported";
				// A later request of one chat adds to what the first one recorded.
				const continued = !!section?.before;
				// Two updates at once must not both add the next part.
				if (
					thread &&
					!continued &&
					host.store.exec(
						"SELECT 1 FROM chat_imports WHERE import_id = ? AND number = ? LIMIT 1",
						group,
						part?.number ?? 1,
					).length
				)
					return "already_imported";
				const now = new Date().toISOString();
				const span = writtenSpan(messages);
				const at = span?.last ?? now;
				const copiedAt = !section || section.number === section.count;
				let updated: WireEvent | null = null;
				if (host.hasConversation(scope, importId))
					host.store.run(
						"UPDATE conversations SET updated_at = ?, last_turn_at = ? WHERE id = ?",
						at,
						at,
						importId,
					);
				else {
					host.store.run(
						"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at) VALUES (?, ?, ?, ?, ?)",
						importId,
						title,
						span?.first ?? now,
						at,
						at,
					);
					updated = host.events.append(
						importId,
						{
							type: "conversation.updated",
							conversationId: importId,
							title,
							...(importedSideChat ? { importedSideChat: true } : {}),
							tediId: null,
						},
						// Reaches lists over an empty chat; the announcement below reaches
						// the ones over another chat.
						{ broadcast: true, at },
					);
				}
				appendMessages(importId, userId, provider, prepared, {
					broadcast: false,
					// Only the last request, the most recent turns, is given to the model.
					forModel: !section || section.number === section.count,
					...(part
						? {
								note: `[Part ${part.number} of ${part.count} of a conversation imported from ${source}. The other parts are separate chats.]`,
							}
						: section?.before
							? {
									note: `[Conversation imported from ${source}. These are its most recent messages; the person can also read ${section.before} earlier ones in this chat that are not included here.]`,
								}
							: messages[0]?.role === "assistant"
								? { note: `[Conversation imported from ${source}.]` }
								: {}),
				});
				if (part?.previousImportId)
					linkNextPart(scope, part.previousImportId, importId);
				if (thread && continued) {
					const [row] = host.store.exec<Pick<ImportRow, "messages">>(
						"SELECT messages FROM chat_imports WHERE conversation_id = ?",
						importId,
					);
					if (row)
						host.store.run(
							"UPDATE chat_imports SET messages = ?, copied_at = ? WHERE conversation_id = ?",
							JSON.stringify([
								...(JSON.parse(row.messages) as StoredMessage[]),
								...saved,
							]),
							copiedAt ? now : null,
							importId,
						);
				} else if (thread)
					host.store.run(
						"INSERT INTO chat_imports (conversation_id, thread_id, import_id, environment_id, provider, number, messages, copied_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
						importId,
						thread.threadId,
						group,
						thread.environmentId ?? null,
						provider,
						part?.number ?? 1,
						JSON.stringify(saved),
						copiedAt ? now : null,
					);
				host.markPersonChats([userId]);
				return updated;
			});
			if (event === "saved") return true;
			if (event === "already_imported") return event;
			if (event) host.announceConversation(event);
			host.flushPersonChatsSoon();
			return true;
		});
	}

	async function prepareOrRefuse(
		scope: WorkspaceScope,
		userId: string,
		messages: ChatImportMessage[],
	) {
		try {
			return await prepare(scope, userId, messages);
		} catch (error) {
			if (error instanceof FileUnavailableError) return null;
			throw error;
		}
	}

	/** Earlier imports of one thread; null unless the workspace is private to the caller. */
	async function findChatImports(
		scope: WorkspaceScope,
		userId: string,
		threadId: string,
	): Promise<SavedChatImport[] | null> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			if (!(await host.onlyOpenableBy(scope, userId))) return null;
			host.bindScope(scope);
			const imports = new Map<string, SavedChatImport>();
			for (const row of host.store.exec<ImportRow & { title: string | null }>(
				`SELECT i.*, c.title FROM chat_imports i JOIN conversations c ON c.id = i.conversation_id
				WHERE i.thread_id = ? ORDER BY i.number, c.created_at`,
				threadId,
			)) {
				const saved = imports.get(row.import_id) ?? {
					importId: row.import_id,
					...(row.environment_id ? { environmentId: row.environment_id } : {}),
					chats: [],
				};
				saved.chats.push({
					conversationId: row.conversation_id,
					title: row.title ?? "",
					number: row.number,
					messages: (JSON.parse(row.messages) as StoredMessage[]).map(
						({ turnId: _, ...message }) => message,
					),
				});
				imports.set(row.import_id, saved);
			}
			return [...imports.values()];
		});
	}

	/** A chat that is replying, waiting or moving must not change underneath. */
	function isBusy(conversationId: string) {
		return (
			!!host.store.get(`conversation-transfer:${conversationId}`) ||
			host.store.exec(
				"SELECT 1 FROM turns WHERE conversation_id = ? AND status IN ('running', 'waiting') UNION ALL SELECT 1 FROM queued_messages WHERE conversation_id = ? AND status IN ('queued', 'next', 'editing') LIMIT 1",
				conversationId,
				conversationId,
			).length > 0
		);
	}

	/**
	 * Adds newer messages from an export, and files a person chose for messages
	 * already here. It only appends: replies, name, pin and earlier messages
	 * stay as they are, and nothing goes back to the source.
	 */
	async function refreshChatImport(
		scope: WorkspaceScope,
		userId: string,
		{ conversationId, savedMessages, messages, files }: ChatImportRefreshInput,
	): Promise<ChatImportRefreshOutcome> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			if (!(await host.onlyOpenableBy(scope, userId))) return "not_private";
			host.bindScope(scope);
			const readRow = () =>
				host.store.exec<ImportRow>(
					"SELECT * FROM chat_imports WHERE conversation_id = ?",
					conversationId,
				)[0];
			if (!readRow()) return "missing";
			const ready = await prepareOrRefuse(scope, userId, messages);
			if (!ready) return "file_unavailable";
			const added: {
				messageId: string;
				ids: string[];
				notice: PreparedMessage;
			}[] = [];
			for (const { messageId, files: forMessage } of files) {
				const resolved = await readFiles(scope, userId, forMessage).catch(
					(error) => {
						if (error instanceof FileUnavailableError) return null;
						throw error;
					},
				);
				if (!resolved) return "file_unavailable";
				added.push({
					messageId,
					ids: forMessage.map(({ id }) => id),
					notice: {
						turnId: crypto.randomUUID(),
						role: "user",
						text: forMessage.map(({ name }) => name).join(", "),
						files: resolved,
					},
				});
			}

			// Reading files yields, so the chat is checked again before the write.
			const outcome = host.ctx.storage.transactionSync(() => {
				const row = readRow();
				if (!row) return "missing";
				if (isBusy(conversationId)) return "busy";
				const saved = JSON.parse(row.messages) as StoredMessage[];
				if (saved.length !== savedMessages) return "changed";
				for (const { messageId, ids, notice } of added) {
					const message = saved.find(({ id }) => id === messageId);
					if (!message || ids.some((id) => message.files?.includes(id)))
						return "changed";
					message.files = [...(message.files ?? []), ...ids];
					notice.text = `Added to “${excerpt(message.turnId)}”: ${notice.text}`;
				}
				const source = chatImportProviderName(row.provider);
				appendMessages(
					conversationId,
					userId,
					row.provider,
					[...added.map(({ notice }) => notice), ...ready.prepared],
					{
						broadcast: true,
						note: `[The next messages were added later from a newer ${source} export of this conversation.]`,
					},
				);
				const now = new Date().toISOString();
				host.store.run(
					"UPDATE chat_imports SET messages = ?, copied_at = ? WHERE conversation_id = ?",
					JSON.stringify([...saved, ...ready.saved]),
					now,
					conversationId,
				);
				const last = added.length ? now : (writtenSpan(messages)?.last ?? now);
				host.store.run(
					"UPDATE conversations SET updated_at = MAX(updated_at, ?), last_turn_at = MAX(COALESCE(last_turn_at, ''), ?) WHERE id = ?",
					last,
					last,
					conversationId,
				);
				host.markPersonChats([userId]);
				return host.events.append(conversationId, {
					type: "conversation.updated",
					conversationId,
					tediId: host.conversationTediId(conversationId),
				});
			});
			if (typeof outcome === "string") return outcome;
			host.announceConversation(outcome);
			host.flushPersonChatsSoon();
			return "saved";
		});
	}

	/** The older-Home chats the caller has copies of, and when each was taken. */
	async function listHomeChatCopies(
		scope: WorkspaceScope,
		userId: string,
	): Promise<ChatImportHomeCopy[] | null> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			if (!(await host.onlyOpenableBy(scope, userId))) return null;
			host.bindScope(scope);
			// A copy taken before the time was recorded was last written then.
			return host.store
				.exec<{ thread_id: string; copied_at: string }>(
					`SELECT i.thread_id, MAX(COALESCE(i.copied_at, c.updated_at)) AS copied_at
					FROM chat_imports i JOIN conversations c ON c.id = i.conversation_id
					WHERE i.provider = ? GROUP BY i.thread_id`,
					HOME_CHAT_PROVIDER,
				)
				.map((row) => ({ threadId: row.thread_id, copiedAt: row.copied_at }));
		});
	}

	return {
		importExternalConversation,
		findChatImports,
		listHomeChatCopies,
		refreshChatImport,
	};
}
