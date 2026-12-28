import {
	CaretDown,
	CaretUp,
	PaperPlaneRight,
	PencilSimple,
	X,
} from "@phosphor-icons/react";
import {
	type Ref,
	useEffect,
	useImperativeHandle,
	useRef,
	useState,
} from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { WithTooltip } from "@/components/kumo/tooltip";
import type { QueuedMessageChange } from "@/lib/workspace-chat-protocol";
import type {
	ChatQueuedMessage,
	ChatTurn,
	WorkspaceChatState,
} from "@/lib/workspace-chat-state";
import {
	useWorkspaceChatAuthor,
	WorkspaceChatAuthor,
} from "./workspace-chat-author";
import { ChatCard } from "./workspace-chat-card";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import { WorkspaceChatMessageFiles } from "./workspace-chat-message-files";
import { ownMessage } from "./workspace-chat-queued";

type ChangeMessage = (change: QueuedMessageChange) => boolean;

export type FollowUpShortcuts = {
	editLatest: () => boolean;
	sendOldest: () => boolean;
};

const PICKED_UP_NOTE_MS = 6_000;

const count = (total: number) => `${total} follow-up${total === 1 ? "" : "s"}`;

/** A few words that tell one follow-up from another in a button's name. */
function snippet(message: ChatQueuedMessage): string {
	const line = message.text.trim().split("\n", 1)[0] ?? "";
	if (!line) return message.attachments?.[0]?.title ?? "message without text";
	const letters = Array.from(line);
	return letters.length > 60 ? `${letters.slice(0, 59).join("")}…` : line;
}

/** Long enough that two lines cannot show all of it. */
const isLong = (text: string) =>
	text.length > 120 || text.trim().split("\n").length > 2;

/** Focus goes back to the message box when a row's own control goes away. */
function focusComposer() {
	if (window.matchMedia?.("(pointer: coarse)").matches) return;
	document
		.querySelector<HTMLTextAreaElement>("[data-workspace-chat-input]")
		?.focus({ preventScroll: true });
}

/**
 * What the agent just took from the queue, for a few seconds. A replay after
 * a reconnect is compared once it is complete, so follow-ups read meanwhile
 * are reported and old ones are not.
 */
function usePickedUp(
	messages: readonly ChatQueuedMessage[],
	turns: readonly ChatTurn[],
	settled: boolean,
): string | null {
	const before = useRef<readonly ChatQueuedMessage[]>([]);
	const [note, setNote] = useState<{ text: string } | null>(null);
	useEffect(() => {
		if (!settled) return;
		const read = before.current.filter(
			({ messageId }) =>
				!messages.some((message) => message.messageId === messageId) &&
				turns.some(
					(turn) =>
						turn.turnId === messageId ||
						turn.added?.some((message) => message.messageId === messageId),
				),
		);
		before.current = messages;
		const [only] = read;
		if (only)
			setNote({
				text:
					read.length === 1
						? `Picked up: “${snippet(only)}”`
						: `Picked up ${count(read.length)}`,
			});
	}, [messages, turns, settled]);
	useEffect(() => {
		if (!note) return;
		const timer = setTimeout(() => setNote(null), PICKED_UP_NOTE_MS);
		return () => clearTimeout(timer);
	}, [note]);
	return note?.text ?? null;
}

/**
 * Messages sent while the agent works that it has not read yet, above the
 * composer so they stay in view however far the thread is scrolled. It shows
 * the next one and the total; the rest open on request, which keeps the
 * thread readable on a phone.
 */
export function FollowUps({
	messages,
	turns,
	running,
	waitingToSend,
	workspaceId,
	canSaveFiles,
	tediNames,
	viewerId,
	online,
	catchingUp,
	lastError,
	onChangeMessage,
	shortcutsRef,
}: {
	/** Unread messages in the order the agent gets to them. */
	messages: readonly ChatQueuedMessage[];
	turns: readonly ChatTurn[];
	running: ChatTurn | null;
	/** Messages of this tab the workspace has not confirmed yet. */
	waitingToSend: number;
	workspaceId: string;
	canSaveFiles: boolean;
	tediNames: Record<string, string>;
	/** The person reading; only their own messages can be changed. */
	viewerId: string | null;
	online: boolean;
	catchingUp: boolean;
	lastError: WorkspaceChatState["lastError"];
	/** Absent for a person who cannot write in this chat. */
	onChangeMessage?: ChangeMessage;
	shortcutsRef: Ref<FollowUpShortcuts>;
}) {
	const [expanded, setExpanded] = useState(false);
	// Until the first replay is complete, a message may look unread that the
	// agent read long ago.
	const [loaded, setLoaded] = useState(!catchingUp);
	if (!catchingUp && !loaded) setLoaded(true);
	// The change sent for a message, until its next queue event answers. A
	// second press in between would act on a message that has moved on.
	const [sent, setSent] = useState<ReadonlyMap<string, number | undefined>>(
		new Map(),
	);
	const [seenError, setSeenError] = useState(lastError);
	if (seenError !== lastError) {
		setSeenError(lastError);
		if (lastError && sent.size) setSent(new Map());
	}
	const connected = online && !catchingUp;
	// No answer comes over a lost connection.
	if (!connected && sent.size) setSent(new Map());
	const pickedUp = usePickedUp(messages, turns, !catchingUp);
	const answererId = running?.respondingTediId ?? null;
	const { name } = useWorkspaceChatAuthor(answererId ?? "", "tedi", tediNames);
	const answerer = answererId ? name : "The agent";

	const change: ChangeMessage | undefined =
		onChangeMessage &&
		((input) => {
			const message = messages.find(
				(item) => item.messageId === input.messageId,
			);
			if (!message || !connected || isSent(message)) return false;
			if (!onChangeMessage(input)) return false;
			setSent((previous) =>
				new Map(previous).set(message.messageId, message.queueSeq),
			);
			return true;
		});
	const isSent = (message: ChatQueuedMessage) =>
		sent.has(message.messageId) &&
		sent.get(message.messageId) === message.queueSeq;
	const canChange = (message: ChatQueuedMessage) =>
		message.authorKind === "person" &&
		Boolean(viewerId) &&
		message.authorId === viewerId;

	// The agent passes over a message while it is being edited.
	const next = messages.find((message) => !message.editing);
	useImperativeHandle(shortcutsRef, () => ({
		editLatest: () => {
			if (
				!change ||
				messages.some((message) => message.editing && canChange(message))
			)
				return false;
			const latest = messages
				.filter(canChange)
				.toSorted((a, b) => a.at.localeCompare(b.at))
				.at(-1);
			return latest
				? change({ action: "begin_edit", messageId: latest.messageId })
				: false;
		},
		sendOldest: () => {
			if (!change) return false;
			// The list can promote a message to the front; "oldest" still
			// means when it was sent. An already promoted steer needs no change.
			const oldest = messages
				.filter(
					(message) =>
						canChange(message) &&
						!message.editing &&
						(message !== next || message.delivery),
				)
				.toSorted((a, b) => a.at.localeCompare(b.at))[0];
			if (!oldest) return false;
			change({ action: "send_next", messageId: oldest.messageId });
			return true;
		},
	}));
	const rows = expanded
		? messages
		: messages.filter((message) => message === next || message.editing);
	const canExpand =
		messages.length > rows.length || rows.some(({ text }) => isLong(text));
	const unsent =
		waitingToSend > 0 && online ? `Sending ${count(waitingToSend)}…` : null;
	const offline = online
		? null
		: waitingToSend > 0
			? `Offline. ${count(waitingToSend)} not sent yet, going out when chat reconnects.`
			: messages.length
				? "Offline. You can change follow-ups when chat reconnects."
				: null;
	const shown =
		loaded && (messages.length > 0 || offline || unsent || pickedUp);

	return (
		<>
			{/* Always mounted, so a screen reader hears what changes in it. */}
			<div className="sr-only" role="status">
				{shown ? [offline, unsent, pickedUp].filter(Boolean).join(" ") : null}
			</div>
			{shown ? (
				<ChatCard
					aria-label="Follow-ups"
					className="workspace-chat-tray workspace-chat-follow-ups"
					data-testid="workspace-chat-follow-ups"
					title={
						messages.length ? `${count(messages.length)} waiting` : "Follow-ups"
					}
					meta={
						<span aria-hidden={Boolean(offline || unsent || pickedUp)}>
							{[
								offline,
								unsent,
								pickedUp ??
									(messages.length && running && !offline && !unsent
										? `${answerer} gets to ${messages.length === 1 ? "it next" : "them in this order"}.`
										: null),
							]
								.filter(Boolean)
								.join(" ")}
						</span>
					}
					status={
						canExpand || expanded ? (
							<Button
								aria-expanded={expanded}
								icon={
									expanded ? <CaretUp aria-hidden /> : <CaretDown aria-hidden />
								}
								onClick={() => setExpanded(!expanded)}
								size="xs"
								type="button"
								variant="ghost"
							>
								{expanded
									? "Show less"
									: messages.length > 1
										? `Show all ${messages.length}`
										: "Show all"}
							</Button>
						) : null
					}
				>
					{rows.length ? (
						<ol
							aria-label="Follow-ups not read yet"
							className="workspace-chat-tray-list"
						>
							{rows.map((message) => (
								<FollowUp
									key={message.messageId}
									message={message}
									isNext={message === next}
									expanded={expanded}
									busy={isSent(message)}
									connected={connected}
									workspaceId={workspaceId}
									canSaveFiles={canSaveFiles}
									tediNames={tediNames}
									viewerId={viewerId}
									onChangeMessage={canChange(message) ? change : undefined}
								/>
							))}
						</ol>
					) : null}
				</ChatCard>
			) : null}
		</>
	);
}

function FollowUp({
	message,
	isNext,
	expanded,
	busy,
	connected,
	workspaceId,
	canSaveFiles,
	tediNames,
	viewerId,
	onChangeMessage,
}: {
	message: ChatQueuedMessage;
	isNext: boolean;
	expanded: boolean;
	busy: boolean;
	connected: boolean;
	workspaceId: string;
	canSaveFiles: boolean;
	tediNames: Record<string, string>;
	viewerId: string | null;
	onChangeMessage?: ChangeMessage;
}) {
	const { messageId } = message;
	const name = snippet(message);
	const disabled = !connected || busy;
	const editing = message.editing && onChangeMessage;
	return (
		<li
			aria-busy={busy || undefined}
			className="workspace-chat-follow-up"
			data-testid="workspace-chat-queued-message"
		>
			{editing ? null : (
				<div className="workspace-chat-follow-up-tag">
					<Badge variant={isNext ? "secondary" : "outline"}>
						{message.editing
							? "Editing"
							: message.delivery
								? "After this reply"
								: isNext
									? "Next"
									: "Waiting"}
					</Badge>
					{ownMessage(message, viewerId) ? null : (
						<WorkspaceChatAuthor
							id={message.authorId}
							kind={message.authorKind}
							tediNames={tediNames}
						/>
					)}
				</div>
			)}
			{editing ? (
				<FollowUpEditor
					message={message}
					onChangeMessage={onChangeMessage}
					disabled={disabled}
				/>
			) : message.text ? (
				<Text
					as="p"
					role="body"
					className="workspace-chat-follow-up-text"
					data-clamped={!expanded || undefined}
				>
					{message.text}
				</Text>
			) : null}
			{onChangeMessage && !editing ? (
				<div className="workspace-chat-follow-up-actions">
					{isNext && !message.delivery ? null : (
						<WithTooltip label={message.delivery ? "Send now" : "Send next"}>
							<Button
								type="button"
								size="icon-sm"
								variant="ghost"
								icon={<PaperPlaneRight aria-hidden />}
								aria-label={`${message.delivery ? "Send now" : "Send next"}: ${name}`}
								disabled={disabled}
								onClick={() => {
									if (onChangeMessage({ action: "send_next", messageId }))
										focusComposer();
								}}
							/>
						</WithTooltip>
					)}
					<WithTooltip label="Edit">
						<Button
							type="button"
							size="icon-sm"
							variant="ghost"
							icon={<PencilSimple aria-hidden />}
							aria-label={`Edit follow-up: ${name}`}
							disabled={disabled}
							onClick={() =>
								onChangeMessage({ action: "begin_edit", messageId })
							}
						/>
					</WithTooltip>
					<WithTooltip label="Remove">
						<Button
							type="button"
							size="icon-sm"
							variant="ghost"
							icon={<X aria-hidden />}
							aria-label={`Remove follow-up: ${name}`}
							disabled={disabled}
							onClick={() => {
								if (onChangeMessage({ action: "remove", messageId }))
									focusComposer();
							}}
						/>
					</WithTooltip>
				</div>
			) : null}
			<WorkspaceChatFocusChip focus={message.focus} />
			<WorkspaceChatMessageFiles
				workspaceId={workspaceId}
				files={message.attachments}
				chat={
					message.conversationId && message.attachmentSeq
						? {
								conversationId: message.conversationId,
								seq: message.attachmentSeq,
							}
						: undefined
				}
				canSave={canSaveFiles}
			/>
		</li>
	);
}

/** The words of a follow-up; its files stay attached, listed below it. */
function FollowUpEditor({
	message,
	onChangeMessage,
	disabled,
}: {
	message: ChatQueuedMessage;
	onChangeMessage: ChangeMessage;
	disabled: boolean;
}) {
	const [text, setText] = useState(message.text);
	const { messageId } = message;
	const form = useRef<HTMLFormElement>(null);
	// The list scrolls on its own; show the whole editor, not just the cursor.
	useEffect(() => {
		form.current?.scrollIntoView?.({ block: "nearest" });
	}, []);
	const cancel = () => {
		if (onChangeMessage({ action: "cancel_edit", messageId })) focusComposer();
	};
	return (
		<form
			ref={form}
			className="flex w-full flex-col-reverse gap-1"
			data-chat-escape-layer=""
			onSubmit={(event) => {
				event.preventDefault();
				if (disabled || !text.trim()) return;
				if (
					onChangeMessage({
						action: "save_edit",
						messageId,
						text: text.trim(),
					})
				)
					focusComposer();
			}}
		>
			<Textarea
				aria-label="Edit follow-up"
				autoFocus
				rows={2}
				value={text}
				onChange={(event) => setText(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Escape" && !event.nativeEvent.isComposing) {
						event.preventDefault();
						if (!disabled) cancel();
					}
				}}
			/>
			{/* Drawn above the words, because a phone's keyboard leaves few lines. */}
			<div className="flex items-center gap-1">
				<Badge className="mr-auto" variant="outline">
					Editing
				</Badge>
				<Button
					type="button"
					size="xs"
					variant="ghost"
					disabled={disabled}
					onClick={cancel}
				>
					Cancel
				</Button>
				<Button type="submit" size="xs" disabled={disabled || !text.trim()}>
					Save
				</Button>
			</div>
		</form>
	);
}
