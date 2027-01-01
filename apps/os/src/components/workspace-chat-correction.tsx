import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Textarea } from "@/components/kumo/textarea";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

export const ChatCorrectionDraft = createContext<{
	id: string;
	workspaceId: string;
	turnId: string;
	outputId: string;
	note: string;
} | null>(null);

function sourceOutput(value: string) {
	const url = URL.parse(value.trim(), window.location.origin);
	if (url?.origin !== window.location.origin) return undefined;
	return /^\/outputs\/([a-f0-9-]{36})\/?$/i.exec(url.pathname)?.[1];
}

type Person = { id: string; name: string; email: string };

export function WorkspaceChatCorrection({
	workspaceId,
	turnId,
}: {
	workspaceId: string;
	turnId: string;
}) {
	const draft = useContext(ChatCorrectionDraft);
	const prepared =
		draft?.workspaceId === workspaceId && draft.turnId === turnId
			? draft
			: undefined;
	const [open, setOpen] = useState(Boolean(prepared));
	const [source, setSource] = useState(
		prepared ? `/outputs/${prepared.outputId}` : "",
	);
	const [query, setQuery] = useState("");
	const [people, setPeople] = useState<Person[]>();
	const [recipient, setRecipient] = useState<Person>();
	const [note, setNote] = useState(prepared?.note ?? "");
	const [requestId, setRequestId] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [delivered, setDelivered] = useState(false);
	const [error, setError] = useState<string>();
	const outputId = sourceOutput(source);

	useEffect(() => {
		if (!prepared) return;
		setSource(`/outputs/${prepared.outputId}`);
		setNote(prepared.note);
		setPeople(undefined);
		setRecipient(undefined);
		setDelivered(false);
		setRequestId(undefined);
		setOpen(true);
	}, [prepared]);

	async function searchPeople() {
		if (!outputId || query.trim().length < 2 || busy) return;
		setBusy(true);
		setError(undefined);
		setPeople(undefined);
		setRecipient(undefined);
		try {
			const result =
				await osApi.osWorkspaces.conversations.correctionRecipients({
					workspaceId,
					turnId,
					outputId,
					query,
				});
			setPeople(result.people);
		} catch (error) {
			setError(errorMessage(error, "Could not look up recipients."));
		} finally {
			setBusy(false);
		}
	}

	async function send() {
		if (!outputId || !recipient || !note.trim() || busy || delivered) return;
		const id =
			requestId ??
			(prepared?.outputId === outputId && prepared.note === note
				? prepared.id
				: crypto.randomUUID());
		setRequestId(id);
		setBusy(true);
		setError(undefined);
		try {
			await osApi.osWorkspaces.conversations.sendCorrection({
				workspaceId,
				turnId,
				outputId,
				requestId: id,
				recipientId: recipient.id,
				note,
			});
			setDelivered(true);
		} catch (error) {
			setError(
				errorMessage(error, "Delivery could not be confirmed. Retry to check."),
			);
		} finally {
			setBusy(false);
		}
	}

	return (
		<>
			<Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
				Send correction
			</Button>
			<Dialog
				open={open}
				onOpenChange={(next) => {
					if (!busy) setOpen(next);
				}}
			>
				<DialogContent size="sm">
					<DialogTitle>Send a correction</DialogTitle>
					<DialogDescription>
						Tell someone what changed. They must be able to open this answer and
						the corrected file.
					</DialogDescription>
					{delivered ? (
						<Text role="body" aria-live="polite">
							Delivered to {recipient?.name}’s Tedix Inbox.
						</Text>
					) : (
						<>
							<Input
								label="Corrected Tedix file link"
								value={source}
								disabled={busy}
								onChange={(event) => {
									setSource(event.target.value);
									setPeople(undefined);
									setRecipient(undefined);
									setRequestId(undefined);
								}}
							/>
							<Textarea
								label="What changed?"
								maxLength={2000}
								value={note}
								disabled={busy}
								onChange={(event) => {
									setNote(event.target.value);
									setRequestId(undefined);
								}}
							/>
							<form
								className="grid gap-2"
								onSubmit={(event) => {
									event.preventDefault();
									void searchPeople();
								}}
							>
								<Input
									label="Find a person by name or email"
									value={query}
									maxLength={120}
									disabled={busy}
									onChange={(event) => {
										setQuery(event.target.value);
										setPeople(undefined);
										setRecipient(undefined);
									}}
								/>
								<Button
									type="submit"
									variant="secondary"
									disabled={busy || !outputId || query.trim().length < 2}
								>
									Find eligible people
								</Button>
							</form>
							{people?.length === 0 ? (
								<Text role="body" aria-live="polite">
									No matching person can open both links.
								</Text>
							) : (
								people?.map((person) => (
									<Button
										key={person.id}
										variant="outline"
										disabled={busy}
										aria-pressed={recipient?.id === person.id}
										onClick={() => {
											if (recipient?.id !== person.id) setRequestId(undefined);
											setRecipient(person);
										}}
									>
										{person.name}
										{person.name !== person.email ? ` (${person.email})` : ""}
									</Button>
								))
							)}
							{recipient ? (
								<Text role="caption">To: {recipient.name}</Text>
							) : null}
							{error ? (
								<div role="alert">
									<Text role="body">{error}</Text>
								</div>
							) : null}
						</>
					)}
					<DialogFooter>
						<Button
							variant="secondary"
							disabled={busy}
							onClick={() => setOpen(false)}
						>
							{delivered ? "Done" : "Close"}
						</Button>
						{!delivered ? (
							<Button
								disabled={!recipient || !note.trim() || !outputId || busy}
								onClick={() => void send()}
							>
								{requestId ? "Retry delivery" : "Send correction"}
							</Button>
						) : null}
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}

export function ReceivedChatCorrection({
	id,
	onClose,
}: {
	id: string;
	onClose: () => void;
}) {
	const correction = useQuery({
		...osQuery.osWorkspaces.conversations.readCorrection.queryOptions({
			input: { id },
		}),
		retry: false,
		gcTime: 0,
	});
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent size="sm">
				<DialogTitle>Correction to a chat answer</DialogTitle>
				{correction.isPending ? (
					<Text role="body">Opening correction…</Text>
				) : correction.data && !correction.isError ? (
					<>
						<Text role="body" className="whitespace-pre-wrap break-words">
							{correction.data.note}
						</Text>
						<div className="grid gap-2">
							<a
								className="type-tedix-control underline"
								href={correction.data.answer}
							>
								Open original answer
							</a>
							<a
								className="type-tedix-control underline"
								href={correction.data.source}
							>
								Open current source
							</a>
						</div>
					</>
				) : (
					<Text role="body">This correction or its source is unavailable.</Text>
				)}
				<DialogFooter>
					<Button variant="secondary" onClick={onClose}>
						Close
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
