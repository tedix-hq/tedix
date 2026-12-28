import "./workspace-chat.css";
import { GearSix, Microphone, PaperPlaneRight } from "@phosphor-icons/react";
import { type ComponentProps, type ReactNode, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	WithTooltip,
} from "@/components/kumo/tooltip";
import type { FollowUpBehavior } from "@/lib/chat-follow-up-setting";
import { localWorkersAiRouteLabel } from "@/lib/local-inference";
import { dictationSupported } from "@/lib/use-composer-dictation";
import { ComposerInput } from "./composer-input";
import { ComposerStopButton } from "./composer-stop-button";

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
	const { draft, dictation, disabledReason, readOnly, hasAttachments } = input;
	const [canDictate] = useState(dictationSupported);
	const localAiRoute = localWorkersAiRouteLabel();
	const empty = !draft.trim() && !hasAttachments;
	const submit = (alternate?: boolean) => {
		if (dictation.phase === "idle") onSubmit(alternate);
		else if (dictation.phase === "recording") dictation.stop();
	};
	return (
		<form
			className="workspace-chat-composer"
			data-slot="chat-message-box"
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			<div className="workspace-chat-composer-card">
				<ComposerInput {...input} submit={submit} />
				<div className="workspace-chat-composer-row">
					{tools}
					<div className="workspace-chat-meta">
						{recipient}
						{localAiRoute ? (
							<span
								className="type-tedix-caption text-kumo-subtle"
								title="Model requests are billed to your Cloudflare account"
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
							<WithTooltip label="Dictate a message">
								<Button
									aria-label="Start dictation"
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
								{...stop}
								tooltip="Stop. Messages the agent has not read come back here."
							/>
						) : (
							<WithTooltip
								label={
									!steering
										? "Send (Enter). Shift+Enter adds a line."
										: followUp === "queue"
											? "Queue for after this reply (Enter). Ctrl or ⌘+Enter sends it into the reply now."
											: followUp === "steer"
												? "Send to the agent while it works (Enter). Ctrl or ⌘+Enter queues it for after this reply."
												: "Send to the agent while it works (Enter). It reads this at its next step."
								}
							>
								<Button
									aria-label="Send"
									disabled={
										disabledReason !== null ||
										input.uploadsBusy ||
										sendBlocked ||
										empty
									}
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

/** The quiet button that names who answers and lets the person change it. */
export function ChatRecipientMenu({
	compactName,
	name,
	loading,
	defaultLabel,
	tedis,
	onPick,
}: {
	name: string;
	compactName?: string;
	loading: boolean;
	/** The choice that names no tedi. */
	defaultLabel: string;
	tedis: readonly { id: string; name: string }[];
	onPick: (tediId: string | null) => void;
}) {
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
					{defaultLabel}
				</DropdownMenuItem>
				{tedis.map((tedi) => (
					<DropdownMenuItem key={tedi.id} onClick={() => onPick(tedi.id)}>
						{tedi.name}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** The gear in the message box: the model and what else this chat can set. */
export function ChatSettingsPopover({ children }: { children: ReactNode }) {
	return (
		<PopoverRoot>
			<Tooltip>
				<TooltipTrigger
					render={
						<PopoverTrigger
							render={
								<Button
									aria-label="Chat settings"
									className="text-kumo-subtle"
									size="icon-sm"
									type="button"
									variant="ghost"
								/>
							}
						/>
					}
				>
					<GearSix aria-hidden size={16} />
				</TooltipTrigger>
				<TooltipContent>Chat settings</TooltipContent>
			</Tooltip>
			<PopoverContent
				align="end"
				side="top"
				className="grid min-w-48 gap-2 p-3"
			>
				<PopoverTitle className="sr-only">Chat settings</PopoverTitle>
				{children}
			</PopoverContent>
		</PopoverRoot>
	);
}

export function ChatModelSetting({ children }: { children: ReactNode }) {
	return (
		<>
			<span className="type-tedix-label text-kumo-subtle">Model</span>
			{children}
		</>
	);
}
