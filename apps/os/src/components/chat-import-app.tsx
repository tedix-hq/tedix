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
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Button } from "@/components/kumo/button";
import { Combobox } from "@/components/kumo/combobox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { ChatImportFiles } from "@/components/chat-import-files";
import { T3ChatImportHelp } from "@/integrations/t3-code/chat-import-help";
import type {
	ChatExportRequest,
	ChatExportResponse,
	ChatExportResult,
	ChatExportRow,
} from "@/lib/chat-export-reader";
import {
	type ChatImportPreview,
	chatImportPages,
	missingImportFiles,
	previewChatImport,
	saveChatImport,
} from "@/lib/chat-import-save";
import { OPEN_CHAT_IMPORT } from "@/lib/chat-import-open";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
import { absoluteDate } from "@/lib/time";
import { osQuery } from "@/lib/os-query-options";

const CHATGPT_EXPORT_HELP =
	"https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data";
const CLAUDE_EXPORT_HELP =
	"https://support.claude.com/en/articles/9450526-export-your-claude-data";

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
				if ("error" in data) reject(new Error(data.error));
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
	const [selected, setSelected] = useState<ChatExportRow | null>(null);
	const [preview, setPreview] = useState<ChatImportPreview | null>(null);
	const [chosen, setChosen] = useState<ReadonlyMap<string, File>>(new Map());
	// A file that was sent before a failure is not sent again.
	const uploads = useRef(new Map<File, string>());
	const [shownPart, setShownPart] = useState(0);
	const [failure, setFailure] = useState("");
	const [readingFile, setReadingFile] = useState(false);
	const reading = useRef<AbortController | null>(null);
	useEffect(() => () => reading.current?.abort(), []);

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
	const confirm = useMutation({
		gcTime: 0,
		mutationFn: (input: ChatImportPreview) =>
			saveChatImport(input, chosen, uploads.current),
		onSuccess: ({ conversationId, workspaceId }) => {
			setOpen(false);
			void queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.workspaces.personal.key(),
			});
			onSelect(tediChatConversationId(workspaceId, conversationId));
		},
		onError: (error) =>
			setFailure(
				errorMessage(error, "The conversation could not be imported."),
			),
	});
	const busy = readingFile || confirm.isPending;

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

	function chooseFile(file: File) {
		setChatExport(null);
		setSelected(null);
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

	function previewSelected() {
		if (!chatExport || !selected) return;
		const range = selected;
		void readFile(async (signal) => {
			const result = await readExport({ file: chatExport.file, range }, signal);
			if (!signal.aborted && "transcripts" in result)
				await showPreview(result.transcripts, false, signal, result.oneChat);
		});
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

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!busy) setOpen(next);
			}}
			onOpenChangeComplete={(next) => {
				if (next) return;
				setChatExport(null);
				setSelected(null);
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
					<DialogTitle>Import a conversation</DialogTitle>
					<DialogDescription>
						Preview your conversation before importing. Only the title, messages
						shown and files you select go to your private Chats workspace when
						you confirm.
					</DialogDescription>
				</DialogHeader>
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
				) : (
					<div className="my-4 flex flex-col gap-4">
						{desktop && (
							<div className="flex flex-col items-start gap-2">
								<Button
									disabled={busy}
									onClick={() =>
										window.location.assign("/desktop/recent-chats")
									}
								>
									Recent conversations
								</Button>
								<Text role="caption" tone="secondary">
									Choose a Claude Code or Codex conversation on this Mac to
									preview.
								</Text>
							</div>
						)}
						<Input
							label="Conversation file"
							type="file"
							accept=".zip,.json,.jsonl,application/zip,application/json"
							disabled={busy}
							onChange={(event) => {
								const file = event.currentTarget.files?.[0];
								event.currentTarget.value = "";
								if (file) void chooseFile(file);
							}}
						/>
						{!chatExport && (
							<>
								<Text role="caption" tone="secondary">
									Choose a ChatGPT or Claude export, or a Claude Code, Codex or{" "}
									{chatImportProviderName(T3_CHAT_PROVIDER)} session. Files are
									read on this device.
								</Text>
								<Collapsible>
									<CollapsibleDefaultTrigger>
										How to find your conversation file
									</CollapsibleDefaultTrigger>
									<CollapsibleDefaultContent>
										<div className="grid gap-3">
											<Text role="caption" tone="secondary">
												For ChatGPT or Claude, request a data export (
												<Link
													href={CHATGPT_EXPORT_HELP}
													target="_blank"
													rel="noreferrer noopener"
												>
													ChatGPT steps
												</Link>
												,{" "}
												<Link
													href={CLAUDE_EXPORT_HELP}
													target="_blank"
													rel="noreferrer noopener"
												>
													Claude steps
												</Link>
												) and choose the .zip you receive. The conversations
												.json file inside it works too.
											</Text>
											<Text role="caption" tone="secondary">
												For Claude Code or Codex, choose one .jsonl file. On
												Mac, press ⌘⇧G in the file picker and enter
												~/.claude/projects or ~/.codex/sessions.
											</Text>
											<T3ChatImportHelp />
											<Text role="caption" tone="secondary">
												If you import the same conversation again, you can
												reopen it or add just the new messages.
											</Text>
										</div>
									</CollapsibleDefaultContent>
								</Collapsible>
							</>
						)}
						{readingFile ? (
							<LoadingArea
								className="h-16"
								label={chatExport ? "Reading conversation" : "Reading export"}
								size="base"
							/>
						) : null}
						{chatExport ? (
							<div className="flex w-full flex-col items-start gap-2">
								<Combobox
									label="Conversation to import"
									items={chatExport.rows}
									value={selected}
									itemToStringLabel={(row) => row.title}
									isItemEqualToValue={(a, b) => a.start === b.start}
									filter={(row, query) =>
										row.title.toLowerCase().includes(query.trim().toLowerCase())
									}
									disabled={busy}
									onValueChange={setSelected}
								>
									<Combobox.Trigger
										aria-label="Conversation to import"
										render={
											<Button
												variant="outline"
												className="w-full justify-between"
											/>
										}
									>
										<span className="truncate">
											{selected?.title ??
												`Choose one of ${chatExport.rows.length} conversations`}
										</span>
									</Combobox.Trigger>
									<Combobox.Content className="relative z-(--tedix-layer-dropdown) w-[min(32rem,calc(100vw-2rem))]">
										<Combobox.Input
											aria-label="Search conversations by title"
											placeholder="Search by title"
										/>
										<Combobox.Empty>
											No conversation title matches your search.
										</Combobox.Empty>
										<Combobox.List>
											{(row: ChatExportRow) => (
												<Combobox.Item key={row.start} value={row}>
													<span className="min-w-0 flex-1 truncate">
														{row.title}
													</span>
													{row.updatedAt ? (
														<Text role="caption" tone="secondary">
															{absoluteDate(row.updatedAt)}
														</Text>
													) : null}
												</Combobox.Item>
											)}
										</Combobox.List>
									</Combobox.Content>
								</Combobox>
								<Button
									variant="secondary"
									disabled={busy || !selected}
									onClick={previewSelected}
								>
									Preview selected conversation
								</Button>
							</div>
						) : null}
					</div>
				)}
				{failure ? (
					<p role="alert" className="mb-3 text-kumo-danger type-tedix-body">
						{failure}
					</p>
				) : null}
				<DialogFooter>
					<Button
						variant="ghost"
						disabled={confirm.isPending}
						onClick={() => {
							reading.current?.abort();
							reading.current = null;
							setReadingFile(false);
							setOpen(false);
						}}
					>
						Cancel
					</Button>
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
			</DialogContent>
		</Dialog>
	);
}
