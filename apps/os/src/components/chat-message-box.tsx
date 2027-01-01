import "./workspace-chat.css";
import { EntityAvatar } from "@/shared/entity-avatar";
import { WorkActorDirectoryContext } from "./work-actor-avatar";
import {
	Microphone,
	PaperPlaneRight,
	SlidersHorizontal,
} from "@phosphor-icons/react";
import { isImeComposingKey } from "@tedix/chat-transport/composer-semantics";
import {
	useContext,
	type ComponentProps,
	type DragEvent,
	type ReactNode,
	useEffect,
	useEffectEvent,
	useId,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	WithTooltip,
} from "@/components/kumo/tooltip";
import type { FollowUpBehavior } from "@/lib/browser-setting";
import { hasOpenShortcutOverlay, isTypingEvent } from "@/lib/keyboard";
import { localWorkersAiRouteLabel } from "@/lib/local-inference";
import { dictationSupported } from "@/lib/use-composer-dictation";
import { germanCopy } from "@/shared/os-copy-de";
import { useOsLocale } from "@/lib/use-os-locale";
import { ComposerInput } from "./composer-input";
import { DesktopNewChat, inDesktopApp } from "./desktop-new-chat";
import { ComposerStopButton } from "./composer-stop-button";
import {
	carriesChats,
	type DraggedChat,
	draggedChats,
} from "./chat-group-section";

const STOP_PENDING_MAX_MS = 8_000;
/** Stop takes Send's place, so the second half of a double click lands on it. */
const SEND_REPEAT_STOP_GUARD_MS = 500;
/** Kept here, as the first message of a chat remounts its message box. */
let sendClickedAt = Number.NEGATIVE_INFINITY;

const isVisible = (element: HTMLElement) =>
	element.getClientRects().length > 0 &&
	!element.closest("[hidden], [inert], [aria-hidden=true]");

/**
 * The message box of every chat: a new chat, a workspace conversation and an
 * older Home conversation. It owns the field, the order of the controls and
 * the Send, Stop and dictation buttons. What a message is sent to, and which
 * extra controls that conversation has, comes from the caller.
 */
export function ChatMessageBox({
	tools,
	recipient,
	settings,
	usage,
	stop,
	steering = false,
	followUp,
	sendBlocked = false,
	onSubmit,
	...input
}: Omit<ComponentProps<typeof ComposerInput>, "submit"> & {
	/** Adding files and the other controls that change the message. */
	tools: ReactNode;
	/** Where the message goes. */
	recipient?: ReactNode;
	settings?: ReactNode;
	/** This conversation's usage ring. */
	usage?: ReactNode;
	/** Stops the running turn; `null` when nothing can be stopped. */
	stop: { runId: string; onStop: () => void; disabled?: boolean } | null;
	/** A message sent now reaches the agent while it works. */
	steering?: boolean;
	/** What Enter does while the agent works, where a message can also wait. */
	followUp?: FollowUpBehavior;
	/** The message cannot go out yet, whatever is typed. */
	sendBlocked?: boolean;
	onSubmit: (alternate?: boolean) => void;
}) {
	useOsLocale();
	const { draft, dictation, disabledReason, readOnly, hasAttachments } = input;
	const [canDictate] = useState(dictationSupported);
	const form = useRef<HTMLFormElement>(null);
	const addChats = useRef<((chats: readonly DraggedChat[]) => void) | null>(
		null,
	);
	const [chatOver, setChatOver] = useState(false);
	const takesChats =
		input.mentions.chats !== undefined && disabledReason === null && !readOnly;
	const chatDragged = (event: DragEvent) => {
		if (!takesChats || !carriesChats(event.dataTransfer)) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
		setChatOver(true);
	};
	const [stopping, setStopping] = useState<string | null>(null);
	const pending = stop !== null && stopping === stop.runId;
	const stopReply = () => {
		if (!stop || stop.disabled || pending) return;
		setStopping(stop.runId);
		stop.onStop();
	};
	useEffect(() => {
		if (!pending) return;
		const timer = setTimeout(() => setStopping(null), STOP_PENDING_MAX_MS);
		return () => clearTimeout(timer);
	}, [pending, stop?.runId]);
	const onChatKey = useEffectEvent((event: KeyboardEvent) => {
		const escape =
			event.key === "Escape" &&
			!event.altKey &&
			!event.shiftKey &&
			!event.metaKey &&
			!event.ctrlKey;
		const sendWaiting =
			event.key === "Enter" &&
			event.shiftKey &&
			!event.altKey &&
			event.metaKey !== event.ctrlKey;
		if (
			(!escape && !sendWaiting) ||
			event.defaultPrevented ||
			event.repeat ||
			isImeComposingKey(event) ||
			dictation.phase !== "idle"
		)
			return;
		const node = form.current;
		if (!node || !isVisible(node) || hasOpenShortcutOverlay()) return;
		const inside = event.composedPath().includes(node);
		if (!inside) {
			// With two chats open, a key outside both must never act on both.
			if (
				isTypingEvent(event) ||
				Array.from(
					document.querySelectorAll<HTMLElement>(
						'[data-slot="chat-message-box"]',
					),
				).filter(isVisible).length !== 1
			)
				return;
		}
		if (
			escape &&
			stop &&
			!stop.disabled &&
			!Array.from(
				document.querySelectorAll<HTMLElement>("[data-chat-escape-layer]"),
			).some(isVisible)
		) {
			event.preventDefault();
			stopReply();
		} else if (
			sendWaiting &&
			!isTypingEvent(event) &&
			!readOnly &&
			disabledReason === null &&
			input.onSendFollowUp?.()
		) {
			event.preventDefault();
		}
	});
	const listensForChatKeys = Boolean(stop || input.onSendFollowUp);
	useEffect(() => {
		if (!listensForChatKeys) return;
		const onKey = (event: KeyboardEvent) => onChatKey(event);
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [listensForChatKeys]);
	const localAiRoute = localWorkersAiRouteLabel();
	const empty = !draft.trim() && !hasAttachments;
	const submit = (alternate?: boolean) => {
		if (dictation.phase === "idle") onSubmit(alternate);
		else if (dictation.phase === "recording") dictation.stop();
	};
	return (
		<form
			ref={form}
			className="workspace-chat-composer"
			data-slot="chat-message-box"
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			<div
				className="workspace-chat-composer-card"
				data-chat-over={chatOver || undefined}
				onDragEnterCapture={chatDragged}
				onDragOverCapture={chatDragged}
				onDragLeaveCapture={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget as Node | null))
						setChatOver(false);
				}}
				onDropCapture={(event) => {
					setChatOver(false);
					if (!takesChats || !carriesChats(event.dataTransfer)) return;
					event.preventDefault();
					event.stopPropagation();
					addChats.current?.(draggedChats(event.dataTransfer));
				}}
			>
				{inDesktopApp() ? (
					<DesktopNewChat
						draft={input.draft}
						setDraft={input.setDraft}
						empty={empty}
						onStash={input.onStash}
						blocked={
							readOnly || disabledReason !== null || dictation.phase !== "idle"
						}
					/>
				) : null}
				<ComposerInput {...input} addChatsRef={addChats} submit={submit} />
				<div className="workspace-chat-composer-row">
					{tools}
					<div className="workspace-chat-meta">
						{recipient}
						{localAiRoute ? (
							<span
								className="type-tedix-caption text-kumo-subtle"
								title={germanCopy(
									"Model requests are billed to your Cloudflare account",
									"Modellanfragen werden über dein Cloudflare-Konto abgerechnet",
								)}
							>
								{localAiRoute}
							</span>
						) : null}
						{settings}
						{usage}
					</div>
					<div className="workspace-chat-composer-actions">
						{canDictate &&
						dictation.phase === "idle" &&
						disabledReason === null ? (
							<WithTooltip
								label={germanCopy("Dictate a message", "Nachricht diktieren")}
							>
								<Button
									aria-label={germanCopy("Start dictation", "Diktat starten")}
									disabled={readOnly}
									onClick={() => void dictation.start().catch(() => undefined)}
									size="icon-sm"
									type="button"
									variant="ghost"
								>
									<Microphone aria-hidden />
								</Button>
							</WithTooltip>
						) : null}
						{/* While the agent works and nothing is typed, the Send slot is
						    Stop. Typing turns it back into Send, which steers the turn. */}
						{stop && empty && dictation.phase === "idle" ? (
							<ComposerStopButton
								pending={pending}
								disabled={stop.disabled}
								onStop={(event) => {
									// `detail` is 0 for the keyboard, which cannot double click.
									if (
										event.detail > 0 &&
										performance.now() - sendClickedAt <
											SEND_REPEAT_STOP_GUARD_MS
									)
										return;
									stopReply();
								}}
								tooltip={germanCopy(
									"Stop. Messages the agent has not read come back here.",
									"Anhalten. Ungelesene Nachrichten erscheinen wieder hier.",
								)}
							/>
						) : (
							<WithTooltip
								label={
									!steering
										? germanCopy(
												"Send (Enter). Shift+Enter adds a line.",
												"Senden (Eingabe). Umschalt+Eingabe fügt eine neue Zeile ein.",
											)
										: followUp === "queue"
											? germanCopy(
													"Queue for after this reply (Enter). Ctrl or ⌘+Enter sends it into the reply now.",
													"Nach der Antwort senden (Eingabe). Mit Strg oder ⌘+Eingabe sofort senden.",
												)
											: followUp === "steer"
												? germanCopy(
														"Send to the agent while it works (Enter). Ctrl or ⌘+Enter queues it for after this reply.",
														"Sofort an den Agenten senden (Eingabe). Mit Strg oder ⌘+Eingabe erst nach der Antwort senden.",
													)
												: germanCopy(
														"Send to the agent while it works (Enter). It reads this at its next step.",
														"Sofort an den Agenten senden (Eingabe). Er liest die Nachricht beim nächsten Schritt.",
													)
								}
							>
								<Button
									aria-label={germanCopy("Send", "Senden")}
									disabled={
										disabledReason !== null ||
										input.uploadsBusy ||
										sendBlocked ||
										empty
									}
									onClick={(event) => {
										if (event.detail > 0) sendClickedAt = performance.now();
									}}
									size="icon-sm"
									type="submit"
								>
									<PaperPlaneRight aria-hidden />
								</Button>
							</WithTooltip>
						)}
					</div>
				</div>
			</div>
		</form>
	);
}

/** What the general agent is for, where a person picks it or a tedi. */
export const WORKSPACE_AGENT_HINT = "The general agent, for any question";

/** The quiet button that names who answers and lets the person change it. */
export function ChatRecipientMenu({
	compactName,
	name,
	loading,
	defaultLabel,
	defaultHint,
	tedis,
	onPick,
}: {
	name: string;
	compactName?: string;
	loading: boolean;
	/** The choice that names no tedi. */
	defaultLabel: string;
	/** What that choice is for, beside the tedis. */
	defaultHint?: string;
	tedis: readonly { id: string; name: string }[];
	onPick: (tediId: string | null) => void;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						type="button"
						size="sm"
						variant="ghost"
						className="workspace-chat-meta-button workspace-chat-meta-recipient"
						title={loading ? name : `Send to ${name}`}
						aria-label={loading ? name : `Send to ${name}`}
					>
						<span className="truncate">{compactName ?? name}</span>
					</Button>
				}
			/>
			<DropdownMenuContent>
				<DropdownMenuItem onClick={() => onPick(null)}>
					{defaultHint ? (
						<span className="grid min-w-0">
							<span>{defaultLabel}</span>
							<Text as="span" role="caption" tone="secondary">
								{defaultHint}
							</Text>
						</span>
					) : (
						defaultLabel
					)}
				</DropdownMenuItem>
				<DropdownMenuGroup>
					{defaultHint && tedis.length > 0 ? (
						<DropdownMenuLabel>
							Tedis: each set up for a specific job
						</DropdownMenuLabel>
					) : null}
					{tedis.map((tedi) => (
						<DropdownMenuItem key={tedi.id} onClick={() => onPick(tedi.id)}>
							<EntityAvatar
								kind="tedi"
								id={tedi.id}
								name={tedi.name}
								image={directory.get("tedi:" + tedi.id)?.image}
								className="size-5"
							/>
							{tedi.name}
						</DropdownMenuItem>
					))}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** What a key opens directly, with Cmd or Ctrl+Shift. Effort sits beside the models. */
const SETTING_KEYS: Record<string, string> = {
	m: "[data-chat-model-picker]",
	a: "[data-chat-approval-mode]",
	e: "[data-chat-model-picker]",
};

/** The rest of this chat's settings; the model has its own button beside it. */
export function ChatSettingsPopover({ children }: { children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const settingsId = useId();
	const settingsLabel = germanCopy("Chat settings", "Chat-Einstellungen");
	const trigger = useRef<HTMLButtonElement>(null);
	const openSetting = useEffectEvent((event: KeyboardEvent) => {
		const key = event.key.toLowerCase();
		const setting = SETTING_KEYS[key];
		if (
			!setting ||
			!event.shiftKey ||
			event.altKey ||
			event.metaKey === event.ctrlKey ||
			event.defaultPrevented ||
			event.repeat ||
			!trigger.current ||
			!isVisible(trigger.current) ||
			hasOpenShortcutOverlay()
		)
			return;
		// With two chats open, the keys act on the one being typed in.
		const box = trigger.current.closest('[data-slot="chat-message-box"]');
		const boxes = Array.from(
			document.querySelectorAll<HTMLElement>('[data-slot="chat-message-box"]'),
		).filter(isVisible);
		if (boxes.length > 1 && !box?.contains(event.target as Node)) return;
		const direct =
			key === "a" ? null : box?.querySelector<HTMLElement>(setting);
		if (key !== "a" && !direct) return;
		event.preventDefault();
		if (direct) {
			direct.click();
			return;
		}
		setOpen(true);
		requestAnimationFrame(() =>
			document
				.getElementById(settingsId)
				?.querySelector<HTMLElement>(setting)
				?.click(),
		);
	});
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => openSetting(event);
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
	return (
		<PopoverRoot open={open} onOpenChange={setOpen}>
			<Tooltip>
				<TooltipTrigger
					render={
						<PopoverTrigger
							render={
								<Button
									ref={trigger}
									aria-label={settingsLabel}
									className="workspace-chat-meta-settings"
									size="icon-sm"
									type="button"
									variant="ghost"
								/>
							}
						/>
					}
				>
					<SlidersHorizontal aria-hidden size={16} />
				</TooltipTrigger>
				<TooltipContent>{settingsLabel}</TooltipContent>
			</Tooltip>
			<PopoverContent
				align="end"
				side="top"
				className="grid w-80 max-w-[calc(100vw-1rem)] gap-3 p-3"
			>
				<PopoverTitle className="sr-only">{settingsLabel}</PopoverTitle>
				<div id={settingsId} className="contents">
					{children}
				</div>
			</PopoverContent>
		</PopoverRoot>
	);
}

/** One line of the chat settings: what it sets on the left, the choice on the right. */
export function ChatSetting({
	label,
	hint,
	children,
}: {
	label: string;
	hint?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="workspace-chat-setting grid gap-1">
			<div className="flex min-w-0 items-center justify-between gap-3">
				<span className="type-tedix-label shrink-0">{label}</span>
				{children}
			</div>
			{hint ? (
				<Text role="caption" tone="secondary">
					{hint}
				</Text>
			) : null}
		</div>
	);
}
