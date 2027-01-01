/**
 * Saving a finished chat as a repeatable task for the team. Tedix suggests it,
 * the person edits it, and the preview is the whole of what gets saved.
 */

import { germanCopy } from "@/shared/os-copy-de";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isLocalChatModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import { skillSlug } from "@tedix/api-contract/utils/skill-slug";
import { skillInstructionBody } from "@tedix/api-contract/utils/skill-frontmatter";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import {
	type ChatTaskDraft,
	type ChatTaskInput,
	chatTaskSkill,
	copiedFromChat,
} from "@/lib/chat-task";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { readWorkspaceChatTurns } from "@/lib/workspace-chat-markdown";

const refusals = () => ({
	personal_account: germanCopy(
		"This chat read a personal account, so it cannot become a shared task.",
		"Dieser Chat hat ein persönliches Konto gelesen und kann deshalb keine gemeinsame Aufgabe werden.",
	),
	archived: germanCopy(
		"Restore this chat before saving it as a task.",
		"Stelle den Chat wieder her, bevor du ihn als Aufgabe speicherst.",
	),
	gone: germanCopy(
		"This chat no longer exists.",
		"Diesen Chat gibt es nicht mehr.",
	),
	no_access: germanCopy(
		"You need to be able to send messages here to save this chat.",
		"Um diesen Chat zu speichern, musst du hier Nachrichten senden dürfen.",
	),
});

type Chat = { workspaceId: string; conversationId: string };

/** The text of the chat, and a suggestion from its first and latest messages. */
async function readSuggestion(chat: Chat) {
	const { turns } = await readWorkspaceChatTurns(chat);
	const messages = turns.flatMap((turn) =>
		[
			{ role: "user" as const, content: turn.text },
			...(turn.added ?? []).map((message) => ({
				role: "user" as const,
				content: message.text,
			})),
			{ role: "assistant" as const, content: turn.reply },
		].filter(({ content }) => content.trim()),
	);
	const texts = messages.map(({ content }) => content);
	const empty = { texts, proposal: null };
	// A model on a computer keeps its chat off other models.
	if (
		turns.some((turn) =>
			isLocalChatModelId(turn.requestedModelId ?? turn.model),
		)
	)
		return {
			...empty,
			why: germanCopy(
				"This chat used a model on a computer, so it is not sent to another model. Write the task yourself.",
				"Dieser Chat hat ein Modell auf einem Computer genutzt und geht deshalb an kein anderes Modell. Schreibe die Aufgabe selbst.",
			),
		};
	if (!messages.length)
		return {
			...empty,
			why: germanCopy("This chat is empty.", "Dieser Chat ist leer."),
		};
	const sent =
		messages.length > 40
			? [...messages.slice(0, 10), ...messages.slice(-30)]
			: messages;
	const failed = germanCopy(
		"Tedix could not suggest a task just now. Write it yourself, or try again later.",
		"Tedix konnte gerade keine Aufgabe vorschlagen. Schreibe sie selbst oder versuche es später noch einmal.",
	);
	try {
		const { proposal } = await osApi.skills.proposeFromChat({
			messages: sent.map(({ role, content }) => ({
				role,
				content: content.slice(0, 4_000),
			})),
		});
		return { texts, proposal, why: proposal ? null : failed };
	} catch {
		return { ...empty, why: failed };
	}
}

export function ChatTaskDialog({
	workspaceId,
	conversationId,
	title,
	onClose,
}: Chat & { title: string | null; onClose: () => void }) {
	const chat = { workspaceId, conversationId };
	const state = useQuery({
		...osQuery.osShares.shares.chats.get.queryOptions({ input: chat }),
		staleTime: 0,
	});
	const blocked = state.data?.refusal ? refusals()[state.data.refusal] : null;
	const suggestion = useQuery({
		// One entry per chat that no other read or mutation uses.
		queryKey: osQuery.skills.proposeFromChat.key({
			input: {
				messages: [
					{ role: "user", content: `${workspaceId}/${conversationId}` },
				],
			},
		}),
		queryFn: () => readSuggestion(chat),
		enabled: state.isSuccess && !blocked,
		gcTime: 0,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const error = state.error ?? suggestion.error;
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent>
				{error ? (
					<>
						<DialogHeader>
							<DialogTitle>
								{germanCopy(
									"Save as repeatable task",
									"Als wiederholbare Aufgabe speichern",
								)}
							</DialogTitle>
						</DialogHeader>
						<LoadError
							title={germanCopy(
								"The chat could not be loaded",
								"Der Chat konnte nicht geladen werden",
							)}
							error={error}
							onRetry={() => {
								void state.refetch();
								void suggestion.refetch();
							}}
							retrying={state.isFetching || suggestion.isFetching}
						/>
					</>
				) : blocked ? (
					<>
						<DialogHeader>
							<DialogTitle>
								{germanCopy(
									"Save as repeatable task",
									"Als wiederholbare Aufgabe speichern",
								)}
							</DialogTitle>
						</DialogHeader>
						<Alert>
							<AlertDescription>{blocked}</AlertDescription>
						</Alert>
					</>
				) : suggestion.data ? (
					<TaskEditor
						workspaceId={workspaceId}
						suggestion={suggestion.data}
						chatTitle={title}
						onClose={onClose}
					/>
				) : (
					<>
						<DialogHeader>
							<DialogTitle>
								{germanCopy(
									"Save as repeatable task",
									"Als wiederholbare Aufgabe speichern",
								)}
							</DialogTitle>
							<DialogDescription>
								{germanCopy(
									"Reading the chat to suggest a name, steps and what changes each time. Nothing is saved yet.",
									"Der Chat wird gelesen, um Name, Schritte und die wechselnden Angaben vorzuschlagen. Noch ist nichts gespeichert.",
								)}
							</DialogDescription>
						</DialogHeader>
						<LoadingArea className="h-24" />
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}

function TaskEditor({
	workspaceId,
	suggestion,
	chatTitle,
	onClose,
}: {
	workspaceId: string;
	suggestion: Awaited<ReturnType<typeof readSuggestion>>;
	chatTitle: string | null;
	onClose: () => void;
}) {
	const { proposal, texts, why } = suggestion;
	const queryClient = useQueryClient();
	// A chat's title and wording are private until the person types them here.
	const [draft, setDraft] = useState<ChatTaskDraft>(() => ({
		title: proposal?.title ?? "",
		summary: proposal?.summary ?? "",
		steps: proposal?.steps.join("\n") ?? "",
		inputs: proposal?.inputs.map(({ valueInChat: _, ...input }) => input) ?? [],
	}));
	const [preview, setPreview] = useState(false);
	const skill = chatTaskSkill(draft);
	const complete =
		!!skillSlug(draft.title) && !!draft.summary.trim() && !!draft.steps.trim();
	const save = useMutation({
		mutationFn: async () => {
			// The task keeps the chat's workspace, so a teammate's run starts where
			// its files are. A private chat has none to share.
			const { workspace } = await osApi.osWorkspaces.workspaces.personal({
				create: false,
				defaultChats: true,
			});
			const { entry } = await osApi.skills.record({
				...skill,
				...(workspace?.id === workspaceId ? {} : { workspaceId }),
			});
			try {
				await osApi.skills.improve({ id: entry.id, lifecycleState: "active" });
			} catch {
				return { id: entry.id, on: false };
			}
			return { id: entry.id, on: true };
		},
		onSuccess: () =>
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
	});
	const setInput = (index: number, change: Partial<ChatTaskInput>) =>
		setDraft((current) => ({
			...current,
			inputs: current.inputs.map((input, at) =>
				at === index ? { ...input, ...change } : input,
			),
		}));

	if (save.data)
		return (
			<>
				<DialogHeader>
					<DialogTitle>
						{save.data.on
							? germanCopy("Saved for the team", "Für das Team gespeichert")
							: germanCopy("Saved as a draft", "Als Entwurf gespeichert")}
					</DialogTitle>
					<DialogDescription>
						{save.data.on
							? germanCopy(
									"Teammates find it under Skills and start it with Use in chat.",
									"Dein Team findet sie unter Fähigkeiten und startet sie mit „Im Chat verwenden“.",
								)
							: germanCopy(
									"It could not be turned on. Open it and choose Turn on before teammates can use it.",
									"Sie konnte nicht eingeschaltet werden. Öffne sie und wähle Einschalten, bevor dein Team sie nutzen kann.",
								)}
					</DialogDescription>
				</DialogHeader>
				<Text as="p" role="body" className="m-0">
					<Link href={`/skills/${save.data.id}`}>
						{germanCopy("Open the task", "Aufgabe öffnen")}
					</Link>
				</Text>
				<DialogFooter>
					<Button onClick={onClose}>{germanCopy("Done", "Fertig")}</Button>
				</DialogFooter>
			</>
		);

	if (preview)
		return (
			<>
				<DialogHeader>
					<DialogTitle>
						{germanCopy("What your team will see", "Das sieht dein Team")}
					</DialogTitle>
					<DialogDescription>
						{germanCopy(
							"Only this text is saved. The chat, its files and its results are not. Marked words also appear in your chat, so check them.",
							"Nur dieser Text wird gespeichert, nicht der Chat, seine Dateien oder Ergebnisse. Markierte Wörter stehen auch in deinem Chat, prüfe sie.",
						)}
					</DialogDescription>
				</DialogHeader>
				<div
					className="max-h-80 overflow-y-auto rounded-md border border-kumo-line p-3 whitespace-pre-wrap wrap-anywhere"
					data-testid="chat-task-preview"
				>
					{copiedFromChat(
						`${skill.title}\n\n${skillInstructionBody(skill.content).trim()}`,
						[...texts, chatTitle ?? ""],
					).map((part, index) =>
						part.copied ? (
							<mark
								key={index}
								className="rounded-sm bg-kumo-warning-tint text-kumo-default"
							>
								{part.text}
							</mark>
						) : (
							part.text
						),
					)}
				</div>
				{save.isError ? (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(
								save.error,
								germanCopy(
									"The task could not be saved.",
									"Die Aufgabe konnte nicht gespeichert werden.",
								),
							)}
						</AlertDescription>
					</Alert>
				) : null}
				<DialogFooter>
					<Button
						variant="outline"
						disabled={save.isPending}
						onClick={() => setPreview(false)}
					>
						{germanCopy("Back to edit", "Weiter bearbeiten")}
					</Button>
					<Button disabled={save.isPending} onClick={() => save.mutate()}>
						{save.isPending
							? germanCopy("Saving…", "Wird gespeichert …")
							: germanCopy("Save for the team", "Für das Team speichern")}
					</Button>
				</DialogFooter>
			</>
		);

	return (
		<>
			<DialogHeader>
				<DialogTitle>
					{germanCopy(
						"Save as repeatable task",
						"Als wiederholbare Aufgabe speichern",
					)}
				</DialogTitle>
				<DialogDescription>
					{why ??
						germanCopy(
							"Suggested from this chat. Change anything; you see the shared text before it is saved.",
							"Aus diesem Chat vorgeschlagen. Ändere, was du willst. Vor dem Speichern siehst du den geteilten Text.",
						)}
				</DialogDescription>
			</DialogHeader>
			<form
				className="grid min-w-0 gap-3"
				onSubmit={(event) => {
					event.preventDefault();
					if (complete) setPreview(true);
				}}
			>
				<Input
					label={germanCopy("Name", "Name")}
					value={draft.title}
					maxLength={120}
					onChange={(event) =>
						setDraft({ ...draft, title: event.target.value })
					}
				/>
				<Input
					label={germanCopy("What it produces", "Was dabei herauskommt")}
					value={draft.summary}
					maxLength={200}
					onChange={(event) =>
						setDraft({ ...draft, summary: event.target.value })
					}
				/>
				<Label className="grid gap-1">
					{germanCopy("Steps, one per line", "Schritte, einer pro Zeile")}
					<Textarea
						rows={5}
						value={draft.steps}
						maxLength={8_000}
						onChange={(event) =>
							setDraft({ ...draft, steps: event.target.value })
						}
					/>
				</Label>
				<fieldset className="m-0 grid min-w-0 gap-3 border-0 p-0">
					<legend className="mb-1 p-0">
						<Text as="span" role="label" weight="semibold">
							{germanCopy(
								"What changes each time",
								"Was sich jedes Mal ändert",
							)}
						</Text>
					</legend>
					{draft.inputs.map((input, index) => {
						const was = proposal?.inputs.find(
							(entry) => entry.label === input.label,
						)?.valueInChat;
						return (
							<div
								key={index}
								className="grid min-w-0 gap-2 rounded-md border border-kumo-line p-2"
							>
								<div className="flex min-w-0 flex-wrap items-end gap-2">
									<div className="min-w-0 flex-1">
										<Input
											label={germanCopy("Input", "Angabe")}
											value={input.label}
											maxLength={60}
											onChange={(event) =>
												setInput(index, { label: event.target.value })
											}
										/>
									</div>
									<Select
										value={input.kind}
										onValueChange={(kind) =>
											setInput(index, {
												kind: kind === "file" ? "file" : "text",
											})
										}
									>
										<SelectTrigger
											aria-label={germanCopy("Kind of input", "Art der Angabe")}
										>
											<SelectValue>
												{input.kind === "file"
													? germanCopy("A file", "Eine Datei")
													: "Text"}
											</SelectValue>
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="text">Text</SelectItem>
											<SelectItem value="file">
												{germanCopy("A file", "Eine Datei")}
											</SelectItem>
										</SelectContent>
									</Select>
									<Button
										type="button"
										variant="ghost"
										aria-label={germanCopy(
											`Remove ${input.label || "input"}`,
											`${input.label || "Angabe"} entfernen`,
										)}
										onClick={() =>
											setDraft({
												...draft,
												inputs: draft.inputs.filter((_, at) => at !== index),
											})
										}
									>
										{germanCopy("Remove", "Entfernen")}
									</Button>
								</div>
								<Input
									label={germanCopy("What to give", "Was angegeben wird")}
									value={input.description}
									maxLength={200}
									onChange={(event) =>
										setInput(index, { description: event.target.value })
									}
								/>
								{was ? (
									<Text as="span" role="label" tone="secondary">
										{germanCopy(
											`In this chat: ${was} (not saved)`,
											`In diesem Chat: ${was} (wird nicht gespeichert)`,
										)}
									</Text>
								) : null}
							</div>
						);
					})}
					<div>
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() =>
								setDraft({
									...draft,
									inputs: [
										...draft.inputs,
										{ label: "", kind: "text", description: "" },
									],
								})
							}
						>
							{germanCopy("Add input", "Angabe hinzufügen")}
						</Button>
					</div>
				</fieldset>
				<DialogFooter>
					<Button type="submit" disabled={!complete}>
						{germanCopy("Preview what is shared", "Geteilten Text ansehen")}
					</Button>
				</DialogFooter>
			</form>
		</>
	);
}
