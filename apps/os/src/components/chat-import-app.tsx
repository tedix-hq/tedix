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
import {
	readChatExport,
	readChatImportConversation,
} from "@tedix/api-contract/utils/chat-import";
import { readLocalChat } from "@tedix/api-contract/utils/local-chat-import";
import { useEffect, useState } from "react";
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
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

export function ChatImportApp() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [link, setLink] = useState("");
	const [exportRows, setExportRows] = useState<
		ReturnType<typeof readChatExport>
	>([]);
	const [selected, setSelected] = useState("");
	const [preview, setPreview] = useState<ChatImportConfirmInput | null>(null);
	const [failure, setFailure] = useState("");
	const [readingFile, setReadingFile] = useState(false);

	const [omitted, setOmitted] = useState(false);
	function showPreview(transcript: ChatImportTranscript, recentOnly = false) {
		setOmitted(recentOnly);
		setPreview({ importId: crypto.randomUUID(), transcript });
		setFailure("");
	}

	const linkPreview = useMutation({
		gcTime: 0,
		mutationFn: (url: string) =>
			osApi.osWorkspaces.conversations.previewImportLink({ url }),
		onSuccess: (transcript) => showPreview(transcript),
		onError: (error) =>
			setFailure(errorMessage(error, "The share link could not be read.")),
	});
	const desktop = navigator.userAgent.includes("TedixRecentChats/1");
	useEffect(() => {
		if (!desktop || !open || preview || readingFile || linkPreview.isPending)
			return;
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
	}, [desktop, open, preview, readingFile, linkPreview.isPending]);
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
	const busy = readingFile || linkPreview.isPending || confirm.isPending;

	async function chooseFile(file: File) {
		setFailure("");
		setExportRows([]);
		setSelected("");
		setReadingFile(true);
		try {
			if (file.size > CHAT_IMPORT_MAX_EXPORT_BYTES)
				throw new Error("Choose a conversation file up to 32 MB.");
			const source = await file.text();
			if (file.name.toLowerCase().endsWith(".jsonl")) {
				const local = readLocalChat(source);
				showPreview(local.transcript, local.omitted);
				return;
			}
			const rows = readChatExport(source);
			if (rows.length === 1 && rows[0])
				showPreview(readChatImportConversation(rows[0]));
			else setExportRows(rows);
		} catch (error) {
			setFailure(errorMessage(error, "The export could not be read."));
		} finally {
			setReadingFile(false);
		}
	}

	function previewSelected() {
		const row = exportRows[Number(selected)];
		if (!row) return;
		try {
			showPreview(readChatImportConversation(row));
		} catch (error) {
			setFailure(
				errorMessage(error, "The selected conversation could not be read."),
			);
		}
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!busy) setOpen(next);
			}}
			onOpenChangeComplete={(next) => {
				if (next) return;
				setLink("");
				setExportRows([]);
				setSelected("");
				setPreview(null);
				setFailure("");
				linkPreview.reset();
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
						<form
							className="flex flex-col items-start gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								setFailure("");
								linkPreview.mutate(link.trim());
							}}
						>
							<Input
								label="Public share link"
								type="url"
								value={link}
								maxLength={512}
								onChange={(event) => setLink(event.target.value)}
								disabled={busy}
							/>
							<Button
								type="submit"
								variant="secondary"
								disabled={busy || !link.trim()}
							>
								{linkPreview.isPending ? "Opening link…" : "Preview link"}
							</Button>
						</form>
						<Input
							label="Or choose a JSON export or JSONL session"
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
							Files are read on this device. Unzip exports first. On Mac, press{" "}
							⌘⇧G in the file picker and enter ~/.claude/projects for Claude
							Code or ~/.codex/sessions for Codex. Choose one .jsonl file.
						</Text>
						{readingFile ? (
							<LoadingArea
								className="h-16"
								label="Reading export"
								size="base"
							/>
						) : null}
						{exportRows.length ? (
							<div className="flex flex-col items-start gap-2">
								<KumoSelect
									label="Conversation to import"
									value={selected || null}
									placeholder="Choose one conversation"
									items={exportRows.map((row, index) => ({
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
						disabled={busy}
						onClick={() => setOpen(false)}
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
