/**
 * Saving a finished chat as a repeatable task for the team. Tedix suggests it,
 * the person edits it, and the preview is the whole of what gets saved.
 */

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

const REFUSALS = {
	personal_account:
		"This chat read a personal account, so it cannot become a shared task.",
	archived: "Restore this chat before saving it as a task.",
	gone: "This chat no longer exists.",
	no_access: "You need to be able to send messages here to save this chat.",
} as const;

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
			why: "This chat used a model on a computer, so it is not sent to another model. Write the task yourself.",
		};
	if (!messages.length) return { ...empty, why: "This chat is empty." };
	const sent =
		messages.length > 40
			? [...messages.slice(0, 10), ...messages.slice(-30)]
			: messages;
	const failed =
		"Tedix could not suggest a task just now. Write it yourself, or try again later.";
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
	const blocked = state.data?.refusal ? REFUSALS[state.data.refusal] : null;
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
							<DialogTitle>Save as repeatable task</DialogTitle>
						</DialogHeader>
						<LoadError
							title="The chat could not be loaded"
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
							<DialogTitle>Save as repeatable task</DialogTitle>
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
							<DialogTitle>Save as repeatable task</DialogTitle>
							<DialogDescription>
								Reading the chat to suggest a name, steps and what changes each
								time. Nothing is saved yet.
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
						{save.data.on ? "Saved for the team" : "Saved as a draft"}
					</DialogTitle>
					<DialogDescription>
						{save.data.on
							? "Teammates find it under Skills and start it with Use in chat."
							: "It could not be turned on. Open it and choose Turn on before teammates can use it."}
					</DialogDescription>
				</DialogHeader>
				<Text as="p" role="body" className="m-0">
					<Link href={`/skills/${save.data.id}`}>Open the task</Link>
				</Text>
				<DialogFooter>
					<Button onClick={onClose}>Done</Button>
				</DialogFooter>
			</>
		);

	if (preview)
		return (
			<>
				<DialogHeader>
					<DialogTitle>What your team will see</DialogTitle>
					<DialogDescription>
						Only this text is saved. The chat, its files and its results are
						not. Marked words also appear in your chat, so check them.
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
							{errorMessage(save.error, "The task could not be saved.")}
						</AlertDescription>
					</Alert>
				) : null}
				<DialogFooter>
					<Button
						variant="outline"
						disabled={save.isPending}
						onClick={() => setPreview(false)}
					>
						Back to edit
					</Button>
					<Button disabled={save.isPending} onClick={() => save.mutate()}>
						{save.isPending ? "Saving…" : "Save for the team"}
					</Button>
				</DialogFooter>
			</>
		);

	return (
		<>
			<DialogHeader>
				<DialogTitle>Save as repeatable task</DialogTitle>
				<DialogDescription>
					{why ??
						"Suggested from this chat. Change anything; you see the shared text before it is saved."}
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
					label="Name"
					value={draft.title}
					maxLength={120}
					onChange={(event) =>
						setDraft({ ...draft, title: event.target.value })
					}
				/>
				<Input
					label="What it produces"
					value={draft.summary}
					maxLength={200}
					onChange={(event) =>
						setDraft({ ...draft, summary: event.target.value })
					}
				/>
				<Label className="grid gap-1">
					Steps, one per line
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
							What changes each time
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
											label="Input"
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
										<SelectTrigger aria-label="Kind of input">
											<SelectValue>
												{input.kind === "file" ? "A file" : "Text"}
											</SelectValue>
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="text">Text</SelectItem>
											<SelectItem value="file">A file</SelectItem>
										</SelectContent>
									</Select>
									<Button
										type="button"
										variant="ghost"
										aria-label={`Remove ${input.label || "input"}`}
										onClick={() =>
											setDraft({
												...draft,
												inputs: draft.inputs.filter((_, at) => at !== index),
											})
										}
									>
										Remove
									</Button>
								</div>
								<Input
									label="What to give"
									value={input.description}
									maxLength={200}
									onChange={(event) =>
										setInput(index, { description: event.target.value })
									}
								/>
								{was ? (
									<Text as="span" role="label" tone="secondary">
										In this chat: {was} (not saved)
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
							Add input
						</Button>
					</div>
				</fieldset>
				<DialogFooter>
					<Button type="submit" disabled={!complete}>
						Preview what is shared
					</Button>
				</DialogFooter>
			</form>
		</>
	);
}
