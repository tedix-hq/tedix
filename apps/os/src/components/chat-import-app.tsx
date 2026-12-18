import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	CHAT_IMPORT_MAX_EXPORT_BYTES,
	type ChatImportConfirmInput,
	type ChatImportTranscript,
	chatImportSpeaker,
} from "@tedix/api-contract/schemas/chat-import";
import {
	readChatExport,
	readChatImportConversation,
} from "@tedix/api-contract/utils/chat-import";
import { useState } from "react";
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

	function showPreview(transcript: ChatImportTranscript) {
		setPreview({ importId: crypto.randomUUID(), transcript });
		setFailure("");
	}

	const linkPreview = useMutation({
		gcTime: 0,
		mutationFn: (url: string) =>
			osApi.osWorkspaces.conversations.previewImportLink({ url }),
		onSuccess: showPreview,
		onError: (error) =>
			setFailure(errorMessage(error, "The share link could not be read.")),
	});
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
				throw new Error(
					"This export is larger than 32 MB. Choose a JSON file containing only the conversation you want.",
				);
			const rows = readChatExport(await file.text());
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
			<DialogTrigger render={<Button size="sm" variant="ghost" />}>
				Import<span className="sr-only"> conversation</span>
			</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Import a conversation</DialogTitle>
					<DialogDescription>
						Preview one ChatGPT or Claude conversation. It’s saved to your
						private Chats workspace only when you confirm. Only message text is
						imported.
					</DialogDescription>
				</DialogHeader>
				{preview ? (
					<section
						aria-label="Conversation preview"
						className="my-4 flex flex-col gap-3"
					>
						<Text role="section">{preview.transcript.title}</Text>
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
							label="Or choose a conversations JSON export"
							type="file"
							accept=".json,application/json"
							disabled={busy}
							onChange={(event) => {
								const file = event.currentTarget.files?.[0];
								event.currentTarget.value = "";
								if (file) void chooseFile(file);
							}}
						/>
						<Text role="caption" tone="secondary">
							If the export is a ZIP, unzip it first. The JSON file is read on
							this device.
						</Text>
						{readingFile ? <Text role="caption">Reading export…</Text> : null}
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
