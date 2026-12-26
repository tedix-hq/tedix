import { ArrowSquareIn } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	CHAT_IMPORT_MAX_EXPORT_BYTES,
	ChatImportTranscriptSchema,
	type ChatImportConfirmInput,
	type ChatImportTranscript,
	chatImportProviderName,
	chatImportSpeaker,
	T3_CHAT_PROVIDER,
} from "@tedix/api-contract/schemas/chat-import";
import { readSessionFile } from "@tedix/api-contract/utils/chat-import-file";
import { useEffect, useRef, useState } from "react";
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
import { T3ChatImportHelp } from "@/integrations/t3-code/chat-import-help";
import { osApi } from "@/lib/api";
import type {
	ChatExportRequest,
	ChatExportResponse,
	ChatExportResult,
	ChatExportRow,
} from "@/lib/chat-export-reader";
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

export function ChatImportApp() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [chatExport, setChatExport] = useState<{
		file: File;
		rows: ChatExportRow[];
	} | null>(null);
	const [selected, setSelected] = useState<ChatExportRow | null>(null);
	// One chat, or the linked parts of a conversation too long for one.
	const [preview, setPreview] = useState<ChatImportConfirmInput[] | null>(null);
	const [shownPart, setShownPart] = useState(0);
	const [failure, setFailure] = useState("");
	const [readingFile, setReadingFile] = useState(false);
	const reading = useRef<AbortController | null>(null);
	useEffect(() => () => reading.current?.abort(), []);

	const [omitted, setOmitted] = useState(false);
	function showPreview(
		transcripts: ChatImportTranscript[],
		recentOnly = false,
		oneChat = false,
	) {
		const ids = transcripts.map(() => crypto.randomUUID());
		setOmitted(recentOnly);
		setFailure("");
		if (oneChat && ids.length > 1) {
			// One chat, filled over several requests; the newest messages come last.
			let before = 0;
			setShownPart(ids.length - 1);
			setPreview(
				transcripts.map((transcript, index) => {
					const section = { number: index + 1, count: ids.length, before };
					before += transcript.messages.length;
					return { importId: ids[0]!, transcript, section };
				}),
			);
			return;
		}
		setShownPart(0);
		setPreview(
			transcripts.map((transcript, index) => ({
				importId: ids[index]!,
				transcript,
				...(ids.length > 1
					? {
							part: {
								number: index + 1,
								count: ids.length,
								previousImportId: ids[index - 1],
								nextImportId: ids[index + 1],
							},
						}
					: {}),
			})),
		);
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
				showPreview([parsed.data], event.detail.omitted === true);
		}
		window.addEventListener("tedix-recent-chat", receive);
		return () => window.removeEventListener("tedix-recent-chat", receive);
	}, [desktop, open, preview, readingFile]);
	const confirm = useMutation({
		gcTime: 0,
		mutationFn: async ([first, ...rest]: ChatImportConfirmInput[]) => {
			const save = osApi.osWorkspaces.conversations.confirmImport;
			// A part that was saved before is left as it is, so a retry is safe.
			let saved = await save(first!);
			for (const [index, input] of rest.entries()) {
				try {
					saved = await save(input);
				} catch (error) {
					throw new Error(
						`${index + 1} of ${rest.length + 1} parts were imported. Choose Import again to finish. ${errorMessage(error, "")}`.trim(),
					);
				}
			}
			return saved;
		},
		onSuccess: ({ conversationId, workspaceId }) => {
			setOpen(false);
			void queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.workspaces.personal.key(),
			});
			void navigate({
				to: "/chat",
				search: {
					workspace: workspaceId,
					conversation: tediChatConversationId(workspaceId, conversationId),
				},
				replace: true,
			});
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
				showPreview(transcripts, omitted);
				return;
			}
			const result = await readExport({ file }, signal);
			if (signal.aborted) return;
			if ("transcripts" in result)
				showPreview(result.transcripts, false, result.oneChat);
			else setChatExport({ file, rows: result.rows });
		});
	}

	function previewSelected() {
		if (!chatExport || !selected) return;
		const range = selected;
		void readFile(async (signal) => {
			const result = await readExport({ file: chatExport.file, range }, signal);
			if (!signal.aborted && "transcripts" in result)
				showPreview(result.transcripts, false, result.oneChat);
		});
	}

	const shown = preview?.[shownPart];
	const oneChat = !!preview?.[0]?.section;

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
				setFailure("");
				confirm.reset();
			}}
		>
			<DialogTrigger
				render={
					<Button
						size="icon-sm"
						variant="ghost"
						title="Import conversation"
						icon={<ArrowSquareIn aria-hidden />}
					/>
				}
			/>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Import a conversation</DialogTitle>
					<DialogDescription>
						Preview a ChatGPT, Claude, Claude Code, Codex or{" "}
						{chatImportProviderName(T3_CHAT_PROVIDER)} conversation. Only the
						title and messages shown here are saved to your private Chats
						workspace when you confirm.
					</DialogDescription>
				</DialogHeader>
				{preview && shown ? (
					<section
						aria-label="Conversation preview"
						className="my-4 flex flex-col gap-3"
					>
						<Text role="section">{shown.transcript.title}</Text>
						<Text role="caption" tone="secondary">
							From {chatImportProviderName(shown.transcript.provider)}
						</Text>
						{shown.transcript.provider === T3_CHAT_PROVIDER && (
							<Text role="body">
								Tool activity and hidden messages are left out. Keys and
								passwords Tedix recognizes are replaced with [Secret removed];
								check the text for others before you import.
							</Text>
						)}
						{preview.length > 1 && (
							<>
								<Text role="body">
									{oneChat
										? `This conversation is long. All ${preview.reduce((sum, { transcript }) => sum + transcript.messages.length, 0)} messages are saved in one chat, shown here in ${preview.length} parts with the newest last.`
										: `This conversation is long, so it is saved as ${preview.length} linked chats.`}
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
										Part {shownPart + 1} of {preview.length}
									</Text>
									<Button
										variant="secondary"
										size="sm"
										disabled={shownPart === preview.length - 1}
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
							{shown.transcript.messages.map(
								({ role, text, sender }, index) => (
									<li key={index} className="border-l border-kumo-line pl-3">
										<Text role="label" tone="secondary">
											{chatImportSpeaker(
												shown.transcript.provider,
												role,
												sender,
											)}
										</Text>
										<p className="whitespace-pre-wrap break-words type-tedix-body">
											{text}
										</p>
									</li>
								),
							)}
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
							accept=".json,.jsonl,application/json"
							disabled={busy}
							onChange={(event) => {
								const file = event.currentTarget.files?.[0];
								event.currentTarget.value = "";
								if (file) void chooseFile(file);
							}}
						/>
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
							), unzip it and choose the conversations .json file.
						</Text>
						<Text role="caption" tone="secondary">
							For Claude Code or Codex, choose one .jsonl file. On Mac, press
							⌘⇧G in the file picker and enter ~/.claude/projects or
							~/.codex/sessions.
						</Text>
						<T3ChatImportHelp />
						<Text role="caption" tone="secondary">
							Files are read on this device.
						</Text>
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
									? "Importing…"
									: preview.length > 1 && !oneChat
										? `Import ${preview.length} linked chats`
										: "Import and open chat"}
							</Button>
						</>
					) : null}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
