import { ArrowSquareIn } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	CHAT_IMPORT_MAX_EXPORT_BYTES,
	ChatImportTranscriptSchema,
	type ChatImportTranscript,
	chatImportProviderName,
	chatImportSpeaker,
	T3_CHAT_PROVIDER,
} from "@tedix/api-contract/schemas/chat-import";
import { readSessionFile } from "@tedix/api-contract/utils/chat-import-file";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import {
	type ChatImportBatch,
	ChatImportChoice,
	type ChatImportOutcome,
	ChatImportResults,
	conversationCount,
} from "@/components/chat-import-batch";
import { ChatImportFiles } from "@/components/chat-import-files";
import { T3ChatImportHelp } from "@/integrations/t3-code/chat-import-help";
import type {
	ChatExportRequest,
	ChatExportResponse,
	ChatExportResult,
	ChatExportRow,
} from "@/lib/chat-export-reader";
import {
	type ChatImportAddress,
	type ChatImportPreview,
	chatImportPages,
	missingImportFiles,
	previewChatImport,
	saveChatImport,
	saveChosenConversation,
} from "@/lib/chat-import-save";
import { OPEN_CHAT_IMPORT } from "@/lib/chat-import-open";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { errorMessage, isConflictError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

const CHATGPT_EXPORT_HELP =
	"https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data";
const CLAUDE_EXPORT_HELP =
	"https://support.claude.com/en/articles/9450526-export-your-claude-data";

/** Keeps the touch height of a link without pushing wrapped lines apart. */
const INLINE_LINK = "max-sm:-my-3 coarse:-my-3";

/** Conversations read and looked up while an earlier one is being saved. */
const IMPORT_READ_AHEAD = 4;

/** The file's content cannot be imported, however often it is read. */
class UnreadableExport extends Error {}

async function readExport(
	request: ChatExportRequest,
	signal: AbortSignal,
): Promise<ChatExportResult> {
	const worker = new Worker(
		new URL("../lib/chat-export.worker.ts", import.meta.url),
		{
			type: "module",
		},
	);
	try {
		return await new Promise((resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), {
				once: true,
			});
			worker.onmessage = ({ data }: MessageEvent<ChatExportResponse>) => {
				if ("error" in data) reject(new UnreadableExport(data.error));
				else resolve(data);
			};
			worker.onerror = () =>
				reject(
					new Error(
						"The browser could not read this export. Try reloading or choose a smaller conversations JSON file from the export.",
					),
				);
			worker.postMessage(request);
		});
	} finally {
		worker.terminate();
	}
}

export function ChatImportApp({
	onSelect,
}: {
	/** Opens a chat the way picking it in the list does. */
	onSelect: (conversationId: string) => void;
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	useEffect(() => {
		const show = () => setOpen(true);
		window.addEventListener(OPEN_CHAT_IMPORT, show);
		return () => window.removeEventListener(OPEN_CHAT_IMPORT, show);
	}, []);
	const [chatExport, setChatExport] = useState<{
		file: Blob;
		rows: ChatExportRow[];
	} | null>(null);
	const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
	const [batch, setBatch] = useState<ChatImportBatch | null>(null);
	// Every conversation handled since the file was chosen, by its place in it.
	const [done, setDone] = useState<ReadonlyMap<number, ChatImportOutcome>>(
		new Map(),
	);
	const stopBatch = useRef(false);
	// A conversation that failed halfway continues with the same chat.
	const unfinished = useRef(new Map<number, ChatImportPreview>());
	const fileInput = useRef<HTMLInputElement>(null);
	const [preview, setPreview] = useState<ChatImportPreview | null>(null);
	const [chosen, setChosen] = useState<ReadonlyMap<string, File>>(new Map());
	// A file that was sent before a failure is not sent again.
	const uploads = useRef(new Map<File, string>());
	const [shownPart, setShownPart] = useState(0);
	const [failure, setFailure] = useState("");
	const [readingFile, setReadingFile] = useState(false);
	const reading = useRef<AbortController | null>(null);
	useEffect(
		() => () => {
			reading.current?.abort();
			stopBatch.current = true;
		},
		[],
	);

	const [omitted, setOmitted] = useState(false);
	async function showPreview(
		transcripts: ChatImportTranscript[],
		recentOnly = false,
		signal?: AbortSignal,
		oneChat?: true,
	) {
		const next = await previewChatImport(transcripts, oneChat);
		if (signal?.aborted) return;
		setOmitted(recentOnly);
		setShownPart(
			next.kind === "new" && next.oneChat ? next.transcripts.length - 1 : 0,
		);
		setChosen(new Map());
		setPreview(next);
		setFailure("");
	}

	const desktop = navigator.userAgent.includes("TedixRecentChats/1");
	useEffect(() => {
		if (!desktop || !open || preview || readingFile) return;
		function receive(event: Event) {
			if (!(event instanceof CustomEvent)) return;
			const parsed = ChatImportTranscriptSchema.safeParse(
				event.detail?.transcript,
			);
			if (parsed.success)
				void showPreview([parsed.data], event.detail.omitted === true);
		}
		window.addEventListener("tedix-recent-chat", receive);
		return () => window.removeEventListener("tedix-recent-chat", receive);
	}, [desktop, open, preview, readingFile]);
	function refreshChats() {
		void queryClient.invalidateQueries({
			queryKey: osQuery.osWorkspaces.workspaces.personal.key(),
		});
	}
	function openChat({ workspaceId, conversationId }: ChatImportAddress) {
		setOpen(false);
		onSelect(tediChatConversationId(workspaceId, conversationId));
	}
	const confirm = useMutation({
		gcTime: 0,
		mutationFn: (input: ChatImportPreview) =>
			saveChatImport(input, chosen, uploads.current),
		onSuccess: (address) => {
			refreshChats();
			openChat(address);
		},
		onError: (error) =>
			setFailure(
				errorMessage(error, "The conversation could not be imported."),
			),
	});
	const saving = confirm.isPending || batch?.running === true;
	const busy = readingFile || saving;

	async function readFile(operation: (signal: AbortSignal) => Promise<void>) {
		setFailure("");
		const controller = new AbortController();
		reading.current = controller;
		setReadingFile(true);
		try {
			await operation(controller.signal);
		} catch (error) {
			if (!controller.signal.aborted)
				setFailure(errorMessage(error, "The export could not be read."));
		} finally {
			if (reading.current === controller) {
				reading.current = null;
				setReadingFile(false);
			}
		}
	}

	function stopReading() {
		reading.current?.abort();
		reading.current = null;
		setReadingFile(false);
	}

	function forgetFile() {
		setChatExport(null);
		setPicked(new Set());
		setBatch(null);
		setDone(new Map());
		unfinished.current.clear();
	}

	function chooseFile(file: File) {
		forgetFile();
		return readFile(async (signal) => {
			if (file.name.toLowerCase().endsWith(".jsonl")) {
				if (file.size > CHAT_IMPORT_MAX_EXPORT_BYTES)
					throw new Error("Choose a session file up to 32 MB.");
				const source = await file.text();
				if (signal.aborted) return;
				const { transcripts, omitted } = readSessionFile(source);
				await showPreview(transcripts, omitted, signal);
				return;
			}
			const result = await readExport({ file }, signal);
			if (signal.aborted) return;
			if ("transcripts" in result)
				await showPreview(result.transcripts, false, signal, result.oneChat);
			else setChatExport({ file: result.file ?? file, rows: result.rows });
		});
	}

	function previewRow(range: ChatExportRow) {
		if (!chatExport) return;
		void readFile(async (signal) => {
			const result = await readExport({ file: chatExport.file, range }, signal);
			if (!signal.aborted && "transcripts" in result)
				await showPreview(result.transcripts, false, signal, result.oneChat);
		});
	}

	/** Reads one conversation and looks up its earlier import. Saves nothing. */
	async function prepareRow(
		file: Blob,
		row: ChatExportRow,
	): Promise<ChatImportPreview> {
		const kept = unfinished.current.get(row.start);
		if (kept) return kept;
		const result = await readExport(
			{ file, range: row },
			new AbortController().signal,
		);
		if (!("transcripts" in result))
			throw new Error("The conversation could not be read.");
		return previewChatImport(result.transcripts, result.oneChat);
	}

	async function importRow(
		row: ChatExportRow,
		prepared: Promise<ChatImportPreview>,
	): Promise<ChatImportOutcome> {
		let next: ChatImportPreview | undefined;
		try {
			next = await prepared;
			const saved = await saveChosenConversation(next);
			unfinished.current.delete(row.start);
			return saved;
		} catch (error) {
			// After a conflict the chat has to be compared with the file again.
			if (next && !isConflictError(error))
				unfinished.current.set(row.start, next);
			else unfinished.current.delete(row.start);
			return {
				status: "failed",
				reason: errorMessage(error, "The conversation could not be imported."),
				...(error instanceof UnreadableExport ? { final: true as const } : {}),
			};
		}
	}

	/** Imports `rows` one by one; `kept` are results a second try leaves alone. */
	async function importRows(
		rows: ChatExportRow[],
		kept: ChatImportBatch | null = null,
	) {
		if (!chatExport || !rows.length) return;
		setFailure("");
		stopBatch.current = false;
		const all = kept?.rows ?? rows;
		const outcomes = new Map(kept?.outcomes);
		for (const { start } of rows) outcomes.delete(start);
		const show = (running: boolean, stopped?: ChatImportBatch["stopped"]) =>
			setBatch({ rows: all, outcomes: new Map(outcomes), running, stopped });
		show(true);
		let stopped: ChatImportBatch["stopped"];
		let failedInARow = 0;
		// Oldest first, so the chat list ends up in the order of the export.
		// They are saved one after the other. Reading and looking up the next few
		// meanwhile takes about half the wait away without changing that order.
		const queue = rows.toReversed();
		const prepared = new Map<number, Promise<ChatImportPreview>>();
		for (const [index, row] of queue.entries()) {
			if (stopBatch.current) {
				stopped = "person";
				break;
			}
			for (const ahead of queue.slice(index, index + IMPORT_READ_AHEAD)) {
				if (prepared.has(ahead.start)) continue;
				const reading = prepareRow(chatExport.file, ahead);
				reading.catch(() => {});
				prepared.set(ahead.start, reading);
			}
			const outcome = await importRow(row, prepared.get(row.start)!);
			prepared.delete(row.start);
			const failed = outcome.status === "failed" && !outcome.final;
			// Without a connection every further conversation would fail at once.
			if (failed && !navigator.onLine) {
				stopped = "connection";
				break;
			}
			outcomes.set(row.start, outcome);
			show(true);
			failedInARow = failed ? failedInARow + 1 : 0;
			if (failedInARow === 3) {
				stopped = "failures";
				break;
			}
		}
		show(false, stopped);
		setDone((before) => new Map([...before, ...outcomes]));
		setPicked(new Set());
		refreshChats();
	}

	const pages = preview ? chatImportPages(preview) : [];
	const shown = pages[shownPart];
	const missing = preview ? missingImportFiles(preview) : [];
	const oneChat = preview?.oneChat;
	const update = preview?.kind === "update" ? preview.plan : null;
	const newCount = pages.reduce((sum, page) => sum + page.messages.length, 0);
	const upToDate = update !== null && !newCount && !chosen.size;
	const thread = preview?.transcripts[0]?.thread;
	const provider = preview?.transcripts[0]?.provider;
	const chosenRows =
		chatExport?.rows.filter(({ start }) => picked.has(start)) ?? [];
	const unsaved =
		batch?.rows.filter(({ start }) => {
			const outcome = batch.outcomes.get(start);
			return !outcome || (outcome.status === "failed" && !outcome.final);
		}) ?? [];

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (saving) return;
				if (!next) stopReading();
				setOpen(next);
			}}
			onOpenChangeComplete={(next) => {
				if (next) return;
				forgetFile();
				setPreview(null);
				setChosen(new Map());
				uploads.current.clear();
				setFailure("");
				confirm.reset();
			}}
		>
			<DialogTrigger
				render={
					<Button
						size="sm"
						variant="ghost"
						aria-label="Import conversation"
						title="Import a conversation from ChatGPT, Claude or another app"
						icon={<ArrowSquareIn size={14} aria-hidden />}
					>
						Import
					</Button>
				}
			/>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Import conversations</DialogTitle>
				</DialogHeader>
				{/* Outside the pinned header, so it scrolls away on a phone. */}
				<DialogDescription className="-mt-3.5">
					{preview ? (
						"Only the title, the messages shown here and the files you choose are saved to your private Chats when you confirm."
					) : batch ? (
						"Imported conversations appear in your private Chats."
					) : chatExport ? (
						"Select what to save to your private Chats. A conversation you imported before only gets its new messages."
					) : (
						<>
							Choose the .zip file from your{" "}
							<Link
								href={CHATGPT_EXPORT_HELP}
								target="_blank"
								rel="noreferrer noopener"
								title="How to export from ChatGPT"
								className={INLINE_LINK}
							>
								ChatGPT export
							</Link>{" "}
							or{" "}
							<Link
								href={CLAUDE_EXPORT_HELP}
								target="_blank"
								rel="noreferrer noopener"
								title="How to export from Claude"
								className={INLINE_LINK}
							>
								Claude export
							</Link>
							.
						</>
					)}
				</DialogDescription>
				{preview && provider ? (
					<section
						aria-label="Conversation preview"
						className="my-4 flex flex-col gap-3"
					>
						<Text role="section">
							{update
								? `Update “${update.last.title}”`
								: preview.transcripts.length > 1
									? shown?.title
									: preview.transcripts[0]?.title}
						</Text>
						<Text role="caption" tone="secondary">
							From {chatImportProviderName(provider)}
							{thread?.side ? " · Side conversation" : ""}
						</Text>
						{thread?.side && (
							<Text role="body">
								This is a side conversation of another thread. It has its own
								chat and never changes the chat of the other thread.
							</Text>
						)}
						{preview.kind === "new" && preview.notice && (
							<Text role="body">{preview.notice}</Text>
						)}
						{update && (
							<>
								<Text role="body">
									{newCount === 0
										? "No new messages. This chat already has every message in the file."
										: newCount === 1
											? "1 new message will be added to the end of this chat."
											: `${newCount} new messages will be added after the ones you have.`}
								</Text>
								<Text role="caption" tone="secondary">
									Your replies, files, chat name and pin stay as they are.
									Nothing is sent to {chatImportProviderName(provider)}, and the
									chat is updated only when you choose a file here.
								</Text>
								{update.changed > 0 && (
									<Text role="body">
										{update.changed === 1
											? "1 message has different text in this file."
											: `${update.changed} messages have different text in this file.`}{" "}
										The chat keeps the text you imported.
									</Text>
								)}
							</>
						)}
						{provider === T3_CHAT_PROVIDER && newCount > 0 && (
							<Text role="body">
								Tool activity, hidden messages and unfinished replies are left
								out. Keys and passwords Tedix recognizes are replaced with
								[Secret removed]; check the text for others before you import.
							</Text>
						)}
						<ChatImportFiles
							missing={missing}
							chosen={chosen}
							disabled={busy}
							onChoose={(key, file) =>
								setChosen((files) => {
									const next = new Map(files);
									if (file) next.set(key, file);
									else next.delete(key);
									return next;
								})
							}
						/>
						{pages.length > 1 && (
							<>
								<Text role="body">
									{update
										? oneChat
											? `The new messages are shown here in ${pages.length} parts.`
											: `The new messages don't fit in one chat, so they are saved in ${pages.length} linked chats.`
										: oneChat
											? `This conversation is long. All ${newCount} messages are saved in one chat, shown here in ${pages.length} parts with the newest last.`
											: `This conversation is long, so it is saved as ${pages.length} linked chats.`}
								</Text>
								<div className="flex flex-wrap items-center gap-2">
									<Button
										variant="secondary"
										size="sm"
										disabled={shownPart === 0}
										onClick={() => setShownPart(shownPart - 1)}
									>
										Previous part
									</Button>
									<Text role="label">
										Part {shownPart + 1} of {pages.length}
									</Text>
									<Button
										variant="secondary"
										size="sm"
										disabled={shownPart === pages.length - 1}
										onClick={() => setShownPart(shownPart + 1)}
									>
										Next part
									</Button>
								</div>
							</>
						)}
						{omitted && (
							<Text role="body">
								Earlier messages were left out. Only the recent turns below will
								be imported.
							</Text>
						)}
						<ol className="flex flex-col gap-4">
							{shown?.messages.map(({ role, text, sender, files }, index) => (
								<li key={index} className="border-l border-kumo-line pl-3">
									<Text role="label" tone="secondary">
										{chatImportSpeaker(provider, role, sender)}
									</Text>
									<p className="whitespace-pre-wrap break-words type-tedix-body">
										{text}
									</p>
									{files?.map((file) => (
										<Text key={file.id} role="caption" tone="secondary">
											File: {file.name}
										</Text>
									))}
								</li>
							))}
						</ol>
					</section>
				) : batch ? (
					<ChatImportResults
						batch={batch}
						disabled={busy}
						onOpen={openChat}
						onPreview={previewRow}
					/>
				) : chatExport ? (
					<ChatImportChoice
						rows={chatExport.rows}
						picked={picked}
						done={done}
						disabled={busy}
						onPick={setPicked}
					/>
				) : (
					<div className="flex flex-col items-start gap-4">
						<input
							ref={fileInput}
							type="file"
							hidden
							aria-label="Conversation file"
							accept=".zip,.json,.jsonl,application/zip,application/json"
							onChange={(event) => {
								const file = event.currentTarget.files?.[0];
								event.currentTarget.value = "";
								if (file) void chooseFile(file);
							}}
						/>
						<Button
							loading={readingFile}
							disabled={busy}
							onClick={() => fileInput.current?.click()}
						>
							{readingFile ? "Reading file…" : "Choose file"}
						</Button>
						<Collapsible className="w-full">
							<CollapsibleDefaultTrigger>
								From Claude Code, Codex or{" "}
								{chatImportProviderName(T3_CHAT_PROVIDER)}
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<div className="flex flex-col items-start gap-3">
									{desktop && (
										<Button
											variant="secondary"
											disabled={busy}
											onClick={() =>
												window.location.assign("/desktop/recent-chats")
											}
										>
											Recent conversations on this Mac
										</Button>
									)}
									<Text role="caption" tone="secondary">
										For Claude Code or Codex, choose one .jsonl file. On Mac,
										press ⌘⇧G in the file picker and enter ~/.claude/projects or
										~/.codex/sessions.
									</Text>
									<T3ChatImportHelp />
								</div>
							</CollapsibleDefaultContent>
						</Collapsible>
					</div>
				)}
				{readingFile && (chatExport || preview) ? (
					<LoadingArea
						className="h-16"
						label="Reading conversation"
						size="base"
					/>
				) : null}
				{failure ? (
					<p role="alert" className="mb-3 text-kumo-danger type-tedix-body">
						{failure}
					</p>
				) : null}
				{(preview || chatExport) && (
					<DialogFooter>
						{!preview && batch ? (
							batch.running ? (
								<Button
									variant="secondary"
									onClick={() => {
										stopBatch.current = true;
									}}
								>
									Stop
								</Button>
							) : (
								<>
									<Button
										variant="ghost"
										disabled={busy}
										onClick={() => {
											setBatch(null);
											setFailure("");
										}}
									>
										Import more
									</Button>
									{unsaved.length > 0 && (
										<Button
											variant="secondary"
											disabled={busy}
											onClick={() => void importRows(unsaved, batch)}
										>
											Try again
										</Button>
									)}
									<Button disabled={busy} onClick={() => setOpen(false)}>
										Done
									</Button>
								</>
							)
						) : (
							<Button
								variant="ghost"
								disabled={saving}
								onClick={() => {
									stopReading();
									setOpen(false);
								}}
							>
								Cancel
							</Button>
						)}
						{!preview && !batch && (
							<>
								{chosenRows.length === 1 && (
									<Button
										variant="secondary"
										disabled={busy}
										onClick={() => previewRow(chosenRows[0]!)}
									>
										Preview
									</Button>
								)}
								<Button
									disabled={busy || !chosenRows.length}
									onClick={() => void importRows(chosenRows)}
								>
									{chosenRows.length
										? `Import ${conversationCount(chosenRows.length)}`
										: "Import"}
								</Button>
							</>
						)}
						{preview ? (
							<>
								<Button
									variant="secondary"
									disabled={busy}
									onClick={() => {
										setPreview(null);
										setChosen(new Map());
										setFailure("");
									}}
								>
									Back
								</Button>
								<Button
									disabled={busy}
									onClick={() => {
										setFailure("");
										confirm.mutate(preview);
									}}
								>
									{confirm.isPending
										? update
											? "Updating…"
											: "Importing…"
										: upToDate
											? "Open chat"
											: update
												? "Update and open chat"
												: preview.kind === "new" && preview.separate
													? "Import as a separate chat"
													: pages.length > 1 && !oneChat
														? `Import ${pages.length} linked chats`
														: "Import and open chat"}
								</Button>
							</>
						) : null}
					</DialogFooter>
				)}
			</DialogContent>
		</Dialog>
	);
}
