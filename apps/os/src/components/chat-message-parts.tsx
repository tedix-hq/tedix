import {
	chatStarterSet,
	readChatStarterSet,
	rememberNextChatStarterSet,
} from "@/components/chat-composer-options";
import { isLocalWorkersAi } from "@/lib/local-inference";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { useEffect, useState } from "react";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import {
	ChatErrorLine,
	chatErrorCategory,
	chatErrorReference,
} from "@/components/chat-structured-content";
import { CostChip } from "@/components/cost-chip";
import { kernelUsageReading } from "@/lib/cost-reading";
import {
	PROVISIONAL_SEND_LABEL,
	type ProvisionalSend,
} from "@/lib/provisional-send";
import { decodeChatContext } from "@/components/chat-transcript";

/**
 * Three starter suggestions for an empty chat. Each new chat shows the next
 * three, and "More ideas" moves on without leaving the page.
 */
export function ChatStarterPrompts({
	onChoose,
}: {
	onChoose: (prompt: string) => void;
}) {
	const [set, setSet] = useState(readChatStarterSet);
	useEffect(() => rememberNextChatStarterSet(set), [set]);
	return (
		<>
			<div
				data-focus-ring="inset"
				className="chat-starter-prompts mt-6 grid w-full !max-w-none gap-2 text-wrap"
			>
				{chatStarterSet(set).map((starter) => (
					<Button
						key={starter.title}
						type="button"
						size="sm"
						variant="outline"
						multiline
						className="w-full justify-start gap-3 px-3 py-2 text-left font-normal!"
						onClick={() => onChoose(starter.prompt)}
					>
						<starter.icon size={18} aria-hidden="true" className="shrink-0" />
						<span className="min-w-0">
							<span className="block truncate font-medium">
								{starter.title}
							</span>
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="block"
								truncate
							>
								{starter.detail}
							</Text>
						</span>
					</Button>
				))}
			</div>
			<div data-focus-ring="inset" className="mt-1">
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className="text-kumo-subtle"
					onClick={() => setSet((current) => current + 1)}
				>
					More ideas
				</Button>
			</div>
		</>
	);
}

/**
 * The provisional user turn: the operator's own message, rendered the instant
 * Send is pressed and retired the moment its durable row lands.
 *
 * It is visibly provisional, never dressed as durable. The bubble is muted and
 * dashed, carries `aria-busy` while the call is in flight, and states its own
 * status in an `aria-live` region — "Sending…" claims nothing about the server,
 * and "Delivery unconfirmed" is neither a success nor a failure, which is the
 * only honest reading of a transport that died mid-send.
 *
 * There is no timestamp: the durable row owns `createdAt`, and printing a
 * client clock beside it would render a time the transcript does not agree
 * with the moment the row arrives.
 */
export function ProvisionalUserBubble({
	send,
	held = false,
}: {
	send: ProvisionalSend;
	/** The send has not left this client: it waits for the socket to return. */
	held?: boolean;
}) {
	const pending = send.state === "sending";
	return (
		<li
			data-slot="provisional-user-message"
			data-provisional-state={send.state}
			data-provisional-key={send.idempotencyKey}
			aria-busy={pending || undefined}
			className="flex w-full min-w-0 max-w-full justify-end"
		>
			<div className="chat-user-bubble flex min-w-0 flex-col gap-1 border border-kumo-hairline border-dashed bg-kumo-tint">
				<Text
					role="body"
					tone="secondary"
					className="m-0 whitespace-pre-wrap break-words tracking-[-0.25px]"
				>
					{decodeChatContext(send.content).content}
				</Text>
				<span
					className="flex items-center justify-end gap-1.5 text-kumo-subtle type-tedix-caption"
					// Polite, not assertive: the send status is progress information,
					// and an assertive region would interrupt the transcript log the
					// operator is already reading.
					aria-live="polite"
					role="status"
				>
					{/* Decorative: this span is already the live region. */}
					{pending ? (
						<span aria-hidden="true" className="flex items-center">
							<Loader aria-label="Sending" size={12} />
						</span>
					) : null}
					{pending && held
						? "Reconnecting… will send"
						: PROVISIONAL_SEND_LABEL[send.state]}
					{send.attempts > 1 ? " · retrying" : ""}
				</span>
			</div>
		</li>
	);
}

export function RunningIndicator({ label }: { label?: string | null }) {
	return (
		<li
			className="flex w-full justify-start"
			data-slot="running-indicator"
			aria-live="polite"
		>
			<div className="flex items-center gap-2 py-1 text-kumo-subtle type-tedix-body">
				{/* Decorative: the <li> above is already the live region. */}
				<span aria-hidden="true" className="flex items-center">
					<Loader aria-label="Working" size={16} />
				</span>
				<span>{label || "Working on it…"}</span>
			</div>
		</li>
	);
}

export function SendFailureBanner({
	outcomeUnknown,
	draftHeld = false,
	error,
	retrying = false,
	onRetry,
}: {
	/** The failure cause; only its plain category and reference id show. */
	error?: unknown;
	retrying?: boolean;
	onRetry?: () => void;
	/**
	 * The transport died with the send in flight, so whether the server
	 * accepted it is genuinely unknown. Saying "Message not sent" would state
	 * the failure case as fact.
	 */
	outcomeUnknown?: boolean;
	/**
	 * The message is held in the unconfirmed bubble above rather than back in
	 * the composer, so the line must not point at an empty composer.
	 */
	draftHeld?: boolean;
}) {
	const message = draftHeld
		? "Message may not have been sent. It is shown above as unconfirmed; Retry sends it once."
		: outcomeUnknown
			? // Neither claim is safe here: the message may already be recorded
				// (so it is not a lost draft), and the composer may be empty.
				"Message may not have been sent. Reload to check before sending it again."
			: "Message not sent. Your draft is intact; Retry sends it once.";
	return (
		<ChatErrorLine
			message={message}
			category={chatErrorCategory(error)}
			referenceId={chatErrorReference(error)}
			onRetry={!outcomeUnknown || draftHeld ? onRetry : undefined}
			retrying={retrying}
		/>
	);
}

/**
 * Shown only while the approval card itself is scrolled out of view: the
 * card is the one place to decide, this just brings the reader back to it.
 */
export function ApprovalInputGate({
	count,
	onShow,
}: {
	count: number;
	onShow?: () => void;
}) {
	return (
		<Alert
			data-slot="chat-approval-gate"
			variant="warning"
			role="status"
			className="mx-auto w-full max-w-3xl"
		>
			<div className="flex w-full items-center justify-between gap-3">
				<span className="min-w-0">
					<Text as="strong" role="body" tone="strong" className="block">
						Waiting for your approval
					</Text>
					<Text as="span" role="label" tone="secondary" className="block">
						{count > 1
							? `${count} requests are waiting above.`
							: "The request is waiting above, or reply ‘approve’."}
					</Text>
				</span>
				{onShow ? (
					<Button size="sm" variant="outline" onClick={onShow}>
						Show
					</Button>
				) : null}
			</div>
		</Alert>
	);
}

/**
 * Conversation cost, from usage the run set already carries — no extra read.
 *
 * It measures the kernel route-planner call on each turn and nothing else:
 * `HomeRun.usage.costUsd` is `computeCost(...)` over the planner's tokens
 * (`apps/api/src/rpc/routers/kernel/turn-work.ts`), and the tool/body work of a
 * turn is attributed on the call ledger instead. So the chip names what it
 * measured rather than implying the conversation's total, and a run whose usage
 * was omitted makes the number a floor rather than silently shrinking it.
 */
export function ConversationCostChip({ runs }: { runs: readonly HomeRun[] }) {
	const usages = runs
		.map((run) => run.usage)
		.filter((usage): usage is NonNullable<HomeRun["usage"]> => Boolean(usage));
	return (
		<CostChip
			className="bg-transparent! text-kumo-subtle!"
			reading={kernelUsageReading(usages)}
			subject={
				isLocalWorkersAi()
					? "Planning estimate; inference is billed to your inference account"
					: "Planning cost for this conversation, on platform-included credits"
			}
		/>
	);
}
