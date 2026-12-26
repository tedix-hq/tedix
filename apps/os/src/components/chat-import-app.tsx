import { ArrowSquareIn } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	CHAT_IMPORT_MAX_EXPORT_BYTES,
	ChatImportTranscriptSchema,
	type ChatImportConfirmInput,
	type ChatImportTranscript,
	chatImportSpeaker,
} from "@tedix/api-contract/schemas/chat-import";
import { readLocalChat } from "@tedix/api-contract/utils/local-chat-import";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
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
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import type {
	ChatExportRequest,
	ChatExportResponse,
	ChatExportResult,
	ChatExportRow,
} from "@/lib/chat-export-reader";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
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
	const [selected, setSelected] = useState("");
	const [preview, setPreview] = useState<ChatImportConfirmInput | null>(null);
	const [failure, setFailure] = useState("");
	const [readingFile, setReadingFile] = useState(false);
	const reading = useRef<AbortController | null>(null);
	useEffect(() => () => reading.current?.abort(), []);

	const [omitted, setOmitted] = useState(false);
	function showPreview(transcript: ChatImportTranscript, recentOnly = false) {
		setOmitted(recentOnly);
		setPreview({ importId: crypto.randomUUID(), transcript });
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
				showPreview(parsed.data, event.detail.omitted === true);
		}
		window.addEventListener("tedix-recent-chat", receive);
		return () => window.removeEventListener("tedix-recent-chat", receive);
	}, [desktop, open, preview, readingFile]);
	const confirm = useMutation({
		gcTime: 0,
		mutationFn: (input: ChatImportConfirmInput) =>
			osApi.osWorkspaces.conversations.confirmImport(input),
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
		setSelected("");
		return readFile(async (signal) => {
			if (file.name.toLowerCase().endsWith(".jsonl")) {
				if (file.size > CHAT_IMPORT_MAX_EXPORT_BYTES)
					throw new Error(
						"Choose a Claude Code or Codex session file up to 32 MB.",
					);
				const source = await file.text();
				if (signal.aborted) return;
				const local = readLocalChat(source);
				showPreview(local.transcript, local.omitted);
				return;
			}
			const result = await readExport({ file }, signal);
			if (signal.aborted) return;
			if ("transcript" in result) showPreview(result.transcript);
			else setChatExport({ file, rows: result.rows });
		});
	}

	function previewSelected() {
		if (!chatExport || !selected) return;
		const range = chatExport.rows[Number(selected)];
		if (!range) return;
		void readFile(async (signal) => {
			const result = await readExport({ file: chatExport.file, range }, signal);
			if (!signal.aborted && "transcript" in result)
				showPreview(result.transcript);
		});
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!busy) setOpen(next);
			}}
			onOpenChangeComplete={(next) => {
				if (next) return;
				setChatExport(null);
				setSelected("");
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
						Preview a ChatGPT, Claude, Claude Code or Codex conversation. Only
						the title and messages shown here are saved to your private Chats
						workspace when you confirm.
					</DialogDescription>
				</DialogHeader>
				{preview ? (
					<section
						aria-label="Conversation preview"
						className="my-4 flex flex-col gap-3"
					>
						<Text role="section">{preview.transcript.title}</Text>
						{omitted && (
							<Text role="body">
								Earlier messages were left out. Only the recent turns below will
								be imported.
							</Text>
						)}
						<ol className="flex flex-col gap-4">
							{preview.transcript.messages.map(({ role, text }, index) => (
								<li key={index} className="border-l border-kumo-line pl-3">
									<Text role="label" tone="secondary">
										{chatImportSpeaker(preview.transcript.provider, role)}
									</Text>
									<p className="whitespace-pre-wrap break-words type-tedix-body">
										{text}
									</p>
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
							<div className="flex flex-col items-start gap-2">
								<KumoSelect
									label="Conversation to import"
									value={selected || null}
									placeholder="Choose one conversation"
									items={chatExport.rows.map((row, index) => ({
										value: String(index),
										label: `${index + 1}. ${row.title}`,
									}))}
									disabled={busy}
									onValueChange={(value) => setSelected(value ?? "")}
								/>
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
								{confirm.isPending ? "Importing…" : "Import and open chat"}
							</Button>
						</>
					) : null}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
