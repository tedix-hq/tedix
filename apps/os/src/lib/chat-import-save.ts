import type {
	ChatImportConfirmInput,
	ChatImportFile,
	ChatImportMessage,
	ChatImportRefreshInput,
	ChatImportTranscript,
} from "@tedix/api-contract/schemas/chat-import";
import {
	type ChatRefreshPlan,
	planChatRefresh,
} from "@tedix/api-contract/utils/chat-import-refresh";
import type { MissingImportFile } from "@/components/chat-import-files";
import { osApi } from "./api";
import { errorMessage } from "./orpc-error";
import { uploadWorkspaceChatFile } from "./workspace-file-upload";

export type ChatImportPreview =
	| {
			kind: "new";
			transcripts: ChatImportTranscript[];
			/** One chat, or the linked parts of a conversation too long for one. */
			inputs: ChatImportConfirmInput[];
			/** The inputs fill a single chat, one request after the other. */
			oneChat?: true;
			/** Where chosen files go; set when the source names its threads. */
			workspaceId?: string;
			/** Why this becomes a new chat instead of updating an earlier one. */
			notice?: string;
			separate?: true;
	  }
	| {
			kind: "update";
			transcripts: ChatImportTranscript[];
			/** Every new message goes to the chat that exists. */
			oneChat?: true;
			workspaceId: string;
			plan: ChatRefreshPlan;
	  };

export type ChatImportAddress = { workspaceId: string; conversationId: string };

/** Links the chats of one conversation, after `previous` when some exist. */
function linkedInputs(
	transcripts: ChatImportTranscript[],
	previous?: { importId: string; conversationId: string; number: number },
	separate?: true,
): ChatImportConfirmInput[] {
	const ids = transcripts.map(() => crypto.randomUUID() as string);
	const count = ids.length + (previous?.number ?? 0);
	return transcripts.map((transcript, index) => ({
		importId: ids[index]!,
		transcript,
		...(count > 1
			? {
					part: {
						number: (previous?.number ?? 0) + index + 1,
						count,
						firstImportId: previous?.importId ?? ids[0],
						previousImportId: ids[index - 1] ?? previous?.conversationId,
					},
				}
			: {}),
		...(separate ? { separate } : {}),
	}));
}

/** One chat, filled over several requests; the newest messages come last. */
function oneChatInputs(
	transcripts: ChatImportTranscript[],
	separate?: true,
): ChatImportConfirmInput[] {
	const importId = crypto.randomUUID();
	let before = 0;
	return transcripts.map((transcript, index) => {
		const section = { number: index + 1, count: transcripts.length, before };
		before += transcript.messages.length;
		return {
			importId,
			transcript,
			...(transcripts.length > 1 ? { section } : {}),
			...(separate ? { separate } : {}),
		};
	});
}

/** What choosing this file would do. Nothing is saved yet. */
export async function previewChatImport(
	transcripts: ChatImportTranscript[],
	oneChat?: true,
): Promise<ChatImportPreview> {
	const inputs = (separate?: true) =>
		oneChat
			? oneChatInputs(transcripts, separate)
			: linkedInputs(transcripts, undefined, separate);
	const shape = oneChat && transcripts.length > 1 ? { oneChat } : {};
	const thread = transcripts[0]?.thread;
	if (!thread) return { kind: "new", transcripts, inputs: inputs(), ...shape };
	const { workspaceId, imports } =
		await osApi.osWorkspaces.conversations.findImport({
			threadId: thread.threadId,
		});
	const refresh = await planChatRefresh(imports, transcripts, oneChat);
	if (refresh.status === "ready")
		return {
			kind: "update",
			transcripts,
			workspaceId,
			plan: refresh.plan,
			...(oneChat ? { oneChat } : {}),
		};
	if (refresh.status === "refused" && !refresh.separate)
		throw new Error(refresh.reason);
	const separate = refresh.status === "refused" ? true : undefined;
	return {
		kind: "new",
		transcripts,
		workspaceId,
		inputs: inputs(separate),
		...shape,
		// A ChatGPT or Claude conversation is usually imported once.
		...(refresh.status === "refused"
			? { notice: refresh.reason }
			: oneChat
				? {}
				: {
						notice:
							"Tedix found no chat to update for this thread, so this becomes a new chat.",
					}),
		...(separate ? { separate } : {}),
	};
}

/**
 * Saves one of several chosen conversations without showing it first. It never
 * makes a second copy: that stays a choice in the preview.
 */
export async function saveChosenConversation(
	preview: ChatImportPreview,
): Promise<{
	status: "imported" | "existing" | "updated";
	address: ChatImportAddress;
}> {
	if (preview.kind === "new") {
		if (preview.separate)
			throw new Error(preview.notice ?? "This chat was already imported.");
		return {
			status: "imported",
			address: await saveChatImport(preview, new Map(), new Map()),
		};
	}
	const { workspaceId, plan } = preview;
	if (!chatImportPages(preview).length)
		return {
			status: "existing",
			address: { workspaceId, conversationId: plan.last.conversationId },
		};
	return {
		status: "updated",
		address: await saveChatImport(preview, new Map(), new Map()),
	};
}

/** The messages that would be added, one page for each chat they go to. */
export function chatImportPages(
	preview: ChatImportPreview,
): { title: string; messages: ChatImportMessage[] }[] {
	if (preview.kind === "new") return preview.transcripts;
	const { last, messages, more, chats } = preview.plan;
	return [
		...(messages.length ? [{ title: last.title, messages }] : []),
		...more.map((messages) => ({ title: last.title, messages })),
		...chats,
	];
}

const fileKey = (messageId: string, file: ChatImportFile) =>
	JSON.stringify([messageId, file.id]);

/** Every file the chat would still lack, for new and for earlier messages. */
export function missingImportFiles(
	preview: ChatImportPreview,
): MissingImportFile[] {
	const saved =
		preview.kind === "update"
			? preview.plan.savedFiles.map(({ messageId, excerpt, file }) => ({
					key: fileKey(messageId, file),
					messageKey: messageId,
					excerpt,
					file,
				}))
			: [];
	const added = chatImportPages(preview)
		.flatMap(({ messages }) => messages)
		.flatMap(({ source, text, files = [] }) =>
			// Without a message ID a file could end up on the wrong message.
			source?.id
				? files.map((file) => ({
						key: fileKey(source.id!, file),
						messageKey: source.id!,
						excerpt: text.trim().slice(0, 120),
						file,
					}))
				: [],
		);
	return [...saved, ...added];
}

/**
 * Saves what the preview showed. After a failure it can run again: an import
 * keeps its chat IDs, and an update is worked out again from what was saved.
 */
export async function saveChatImport(
	preview: ChatImportPreview,
	chosen: ReadonlyMap<string, File>,
	uploads: Map<File, string>,
): Promise<ChatImportAddress> {
	const { workspaceId } = preview;
	async function upload(messageId: string, file: ChatImportFile) {
		const picked = chosen.get(fileKey(messageId, file));
		if (!picked || !workspaceId) return file;
		let outputId = uploads.get(picked);
		if (!outputId) {
			// The import stops on a lost connection and is started again.
			outputId = (
				await uploadWorkspaceChatFile(workspaceId, picked, undefined, {
					failWhenOffline: true,
				})
			).resourceId;
			uploads.set(picked, outputId);
		}
		// The chat names the file that was really added.
		return { ...file, name: picked.name.slice(0, 255), outputId };
	}
	async function withFiles(messages: ChatImportMessage[]) {
		const ready: ChatImportMessage[] = [];
		for (const message of messages) {
			const files: ChatImportFile[] = [];
			for (const file of message.files ?? [])
				files.push(
					message.source?.id ? await upload(message.source.id, file) : file,
				);
			ready.push(files.length ? { ...message, files } : message);
		}
		return ready;
	}
	async function saveChats(inputs: ChatImportConfirmInput[]) {
		let saved: ChatImportAddress | undefined;
		for (const [index, input] of inputs.entries()) {
			try {
				const { transcript } = input;
				// A part that was saved before is left as it is, so a retry is safe.
				saved = await osApi.osWorkspaces.conversations.confirmImport({
					...input,
					transcript: {
						...transcript,
						messages: await withFiles(transcript.messages),
					},
				});
			} catch (error) {
				if (!index) throw error;
				throw new Error(
					`${index} of ${inputs.length} parts were imported. Try again to finish. ${errorMessage(error, "")}`.trim(),
				);
			}
		}
		return saved!;
	}
	if (preview.kind === "new") return saveChats(preview.inputs);

	const { transcripts, plan: shown } = preview;
	const { imports } = await osApi.osWorkspaces.conversations.findImport({
		threadId: transcripts[0]!.thread!.threadId,
	});
	const current = await planChatRefresh(
		imports.filter(({ importId }) => importId === shown.importId),
		transcripts,
		preview.oneChat,
	);
	if (current.status !== "ready")
		throw new Error(
			current.status === "refused"
				? current.reason
				: "This chat is no longer in your private Chats. Choose the file again.",
		);
	const { last, messages, more, chats, savedFiles, importId, nextNumber } =
		current.plan;

	const updates = new Map<string, ChatImportRefreshInput>();
	if (messages.length)
		updates.set(last.conversationId, {
			conversationId: last.conversationId,
			savedMessages: last.savedMessages,
			messages: await withFiles(messages),
			files: [],
		});
	for (const { conversationId, savedMessages, messageId, file } of savedFiles) {
		const { outputId, name, id } = await upload(messageId, file);
		if (!outputId) continue;
		const update = updates.get(conversationId) ?? {
			conversationId,
			savedMessages,
			messages: [],
			files: [],
		};
		updates.set(conversationId, update);
		const entry = update.files.find((row) => row.messageId === messageId);
		if (entry) entry.files.push({ id, name, outputId });
		else update.files.push({ messageId, files: [{ id, name, outputId }] });
	}
	for (const update of updates.values())
		await osApi.osWorkspaces.conversations.refreshImport(update);
	let savedMessages = last.savedMessages + messages.length;
	for (const next of more) {
		await osApi.osWorkspaces.conversations.refreshImport({
			conversationId: last.conversationId,
			savedMessages,
			messages: await withFiles(next),
			files: [],
		});
		savedMessages += next.length;
	}
	if (chats.length)
		return saveChats(
			linkedInputs(
				chats,
				{
					importId,
					conversationId: last.conversationId,
					number: nextNumber - 1,
				},
				true,
			),
		);
	return {
		workspaceId: preview.workspaceId,
		conversationId: last.conversationId,
	};
}
