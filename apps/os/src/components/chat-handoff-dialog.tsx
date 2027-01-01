/**
 * Giving part of a private chat to one teammate: pick messages and a person,
 * and take it back again. The picked messages become a document shared with
 * that person by name.
 */

import { useMutation, useQuery } from "@tanstack/react-query";
import { useContext, useRef, useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { osApi } from "@/lib/api";
import { handoffMarkdown } from "@/lib/chat-handoff";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { chatHandoffMessagesQueryOptions } from "@/lib/query-options/chat-handoff";
import { privateChatWorkspaceId } from "@/lib/private-chat-workspace";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { sendKeys } from "@/lib/send-key";

const REFUSALS = {
	personal_account:
		"This chat read a personal account, so it cannot be shared.",
	archived: "Restore this chat before sharing it.",
	gone: "This chat no longer exists.",
	no_access: "You need to be able to send messages here to share this chat.",
} as const;

type Person = { name: string | null; email: string };
type Shared = { outputId: string; path: string; person: Person };

export function ChatHandoffDialog({
	workspaceId,
	conversationId,
	title,
	onClose,
}: {
	workspaceId: string;
	conversationId: string;
	title: string | null;
	onClose: () => void;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const profile = useQuery(userProfileQueryOptions());
	const chat = { workspaceId, conversationId };
	// The server's own reading of whether this chat may leave its owner.
	const state = useQuery({
		...osQuery.osShares.shares.chats.get.queryOptions({ input: chat }),
		staleTime: 0,
	});
	const messages = useQuery(
		chatHandoffMessagesQueryOptions(chat, (id, kind) =>
			kind === "tedi"
				? (directory.get(`tedi:${id}`)?.name ?? "Tedi")
				: (directory.get(`user:${id}`)?.name ?? "Workspace member"),
		),
	);
	const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
	const [name, setName] = useState(`Handoff: ${title ?? "Chat"}`.slice(0, 120));
	const [person, setPerson] = useState("");
	const [note, setNote] = useState("");
	const [choices, setChoices] = useState<Person[]>([]);
	const [shared, setShared] = useState<Shared>();
	const [sends] = useState(sendKeys);
	// A retry with the same words shares the document already saved.
	const saved = useRef<{ key: string; outputId: string }>(undefined);
	const chosen = (messages.data ?? []).filter(
		(message) => picked.has(message.id) && message.content.trim(),
	);
	const share = useMutation({
		mutationFn: async (to: string) => {
			const content = handoffMarkdown(
				chosen,
				profile.data?.name || "Sender",
				window.location.origin,
			);
			const key = JSON.stringify([name, content]);
			if (saved.current?.key !== key) {
				const { output } = await osApi.osWorkspaces.outputs.create(
					sends.keyed({
						workspaceId: await privateChatWorkspaceId(),
						kind: "document" as const,
						title: name.trim(),
						content,
					}),
				);
				saved.current = { key, outputId: output.id };
			}
			const { outputId } = saved.current;
			const result = await osApi.osShares.shares.people.add({
				resourceType: "output",
				resourceId: outputId,
				person: to,
				note: note.trim() || undefined,
			});
			return { outputId, result };
		},
		onSuccess: ({ outputId, result }) => {
			if (result.status === "which_person") {
				setChoices(result.people);
				return;
			}
			setChoices([]);
			setShared({
				outputId,
				path: new URL(result.url).pathname,
				person: { name: null, email: result.invitee.email ?? person },
			});
		},
	});
	const takeBack = useMutation({
		mutationFn: (current: Shared) =>
			osApi.osShares.shares.people.remove({
				resourceType: "output",
				resourceId: current.outputId,
				person: current.person.email,
			}),
	});
	const blocked = state.data?.refusal ? REFUSALS[state.data.refusal] : null;
	const error = share.error ?? takeBack.error;
	const toggle = (id: string, on: boolean) =>
		setPicked((current) => {
			const next = new Set(current);
			if (on) next.add(id);
			else next.delete(id);
			return next;
		});
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Share with teammate</DialogTitle>
					<DialogDescription>
						{shared
							? takeBack.isSuccess
								? `${shared.person.email} can no longer open the handoff. Anything they already copied into their own chat stays there.`
								: `${shared.person.email} finds it under Shared with you and in their Inbox, and can continue in a chat of their own.`
							: "One person in your organization gets the messages you tick, and nothing else from this chat. Files, tool results and images are left out. Text quoted from a source is shared as written."}
					</DialogDescription>
				</DialogHeader>
				{shared ? (
					<Text as="p" role="body" className="m-0">
						<Link href={`/outputs/${shared.outputId}`}>Open the handoff</Link>.
						To take it back later, open it in Files and remove the person under
						Share.
					</Text>
				) : state.isPending || messages.isPending ? (
					<LoadingArea className="h-24" />
				) : state.isError || messages.isError ? (
					<LoadError
						title="The chat could not be loaded"
						error={state.error ?? messages.error}
						onRetry={() => {
							void state.refetch();
							void messages.refetch();
						}}
						retrying={state.isFetching || messages.isFetching}
					/>
				) : blocked ? (
					<Alert>
						<AlertDescription>{blocked}</AlertDescription>
					</Alert>
				) : (
					<form
						id="chat-handoff"
						className="grid min-w-0 gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							if (chosen.length && person.trim() && name.trim())
								share.mutate(person.trim());
						}}
					>
						<fieldset className="m-0 grid max-h-64 min-w-0 gap-2 overflow-y-auto border-0 p-0">
							<legend className="sr-only">Messages to share</legend>
							{messages.data.map((message) =>
								message.content.trim() ? (
									<Checkbox
										key={message.id}
										checked={picked.has(message.id)}
										onCheckedChange={(on) => toggle(message.id, on === true)}
										label={
											<span className="grid min-w-0 gap-0.5">
												<Text as="span" role="label" weight="semibold">
													{message.author ?? "Assistant"}
												</Text>
												<Text
													as="span"
													role="label"
													tone="secondary"
													className="line-clamp-3 wrap-anywhere whitespace-pre-wrap"
												>
													{message.content}
												</Text>
											</span>
										}
									/>
								) : null,
							)}
						</fieldset>
						<Input
							label="Title"
							value={name}
							maxLength={120}
							onChange={(event) => setName(event.target.value)}
						/>
						<Input
							label="Teammate's name or email"
							value={person}
							onChange={(event) => {
								setPerson(event.target.value);
								setChoices([]);
							}}
						/>
						{choices.length ? (
							<div className="flex flex-wrap items-center gap-2">
								<Text as="p" role="label" className="m-0 basis-full">
									Which person did you mean?
								</Text>
								{choices.map((choice) => (
									<Button
										key={choice.email}
										size="sm"
										variant="outline"
										disabled={share.isPending}
										onClick={() => {
											setPerson(choice.email);
											share.mutate(choice.email);
										}}
									>
										{choice.name ? `${choice.name} · ` : ""}
										{choice.email}
									</Button>
								))}
							</div>
						) : null}
						<Input
							label="Note (optional)"
							value={note}
							maxLength={500}
							onChange={(event) => setNote(event.target.value)}
						/>
					</form>
				)}
				{error ? (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(error, "Try again.")}
						</AlertDescription>
					</Alert>
				) : null}
				<DialogFooter>
					{shared ? (
						<>
							{takeBack.isSuccess ? null : (
								<Button
									variant="destructive"
									disabled={takeBack.isPending}
									onClick={() => takeBack.mutate(shared)}
								>
									Take it back
								</Button>
							)}
							<Button onClick={onClose}>Done</Button>
						</>
					) : state.data && !blocked ? (
						<Button
							type="submit"
							form="chat-handoff"
							disabled={
								share.isPending ||
								!chosen.length ||
								!person.trim() ||
								!name.trim()
							}
						>
							{share.isPending
								? "Sharing…"
								: chosen.length === 1
									? "Share 1 message"
									: `Share ${chosen.length} messages`}
						</Button>
					) : null}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
