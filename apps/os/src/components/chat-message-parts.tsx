/** Presentational chat pieces: message bubble, widgets, banners, indicators and starter prompts. */
import {
	chatStarterSet,
	readChatStarterSet,
	rememberNextChatStarterSet,
} from "@/components/chat-composer-options";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { BrowserAgentSeatSchema } from "@tedix/api-contract/schemas/browser-agent-seat";
import { isLocalWorkersAi } from "@/lib/local-inference";
import { ArrowDown, FolderSimple } from "@phosphor-icons/react";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { Fragment, useEffect, useState } from "react";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { Badge } from "@/components/kumo/badge";
import { ChatMessageActions } from "@/components/chat-message-actions";
import { ChatMarkdown } from "@/components/chat-markdown";
import { HomeToolResult } from "@/components/home-tool-result";
import {
	ChatErrorLine,
	chatErrorCategory,
	chatErrorReference,
	StructuredChatContent,
} from "@/components/chat-structured-content";
import { Surface } from "@/components/kumo/surface";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { CostChip } from "@/components/cost-chip";
import { kernelUsageReading } from "@/lib/cost-reading";
import {
	PROVISIONAL_SEND_LABEL,
	type ProvisionalSend,
} from "@/lib/provisional-send";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { WidgetFrame } from "@/components/widget-frame";
import { chatWidgetTargetsFromMetadata } from "@/lib/chat-widget-targets";
import {
	directReadError,
	directReadResult,
} from "@/components/chat-direct-read";
import {
	type ChatContext,
	decodeChatContext,
} from "@/components/chat-transcript";

/**
 * Renders a direct-read tool result. Every string here is tool-authored — the
 * object keys as much as the values — so each goes through
 * `sanitizeUntrustedText` at the render site, per the rule in
 * `@/lib/untrusted-text`: a sanitizer a component has to remember to call is
 * one that eventually gets skipped, and this component was the proof.
 *
 * React already escapes markup on this path, so the residual risk is the
 * invisible characters — a U+202E dropped into a key or value reorders the
 * operator's own reading flow without changing the string.
 *
 * Exported for the rendering tests.
 */
export function StructuredReadResult({ value }: { value: unknown }) {
	if (Array.isArray(value)) {
		const items = value.slice(0, 20);
		const omitted = value.length - items.length;
		return (
			<div className="grid gap-2">
				{items.map((item, index) => (
					<Surface key={index} className="p-2">
						<StructuredReadResult value={item} />
					</Surface>
				))}
				{omitted > 0 && (
					<Text role="caption" tone="secondary">
						{`${omitted} ${omitted === 1 ? "item" : "items"} omitted`}
					</Text>
				)}
			</div>
		);
	}
	if (value && typeof value === "object") {
		const entries = Object.entries(value);
		const fields = entries.slice(0, 40);
		const omitted = entries.length - fields.length;
		return (
			<>
				<dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[minmax(8rem,auto)_1fr]">
					{fields.map(([key, item]) => (
						<Fragment key={key}>
							<Text as="dt" role="label" tone="secondary" weight="medium">
								{sanitizeUntrustedText(key)}
							</Text>
							<Text as="dd" role="body" className="m-0 min-w-0 break-words">
								{item && typeof item === "object" ? (
									<StructuredReadResult value={item} />
								) : (
									sanitizeUntrustedText(String(item ?? "—"))
								)}
							</Text>
						</Fragment>
					))}
				</dl>
				{omitted > 0 && (
					<Text role="caption" tone="secondary">
						{`${omitted} ${omitted === 1 ? "field" : "fields"} omitted`}
					</Text>
				)}
			</>
		);
	}
	return <span>{sanitizeUntrustedText(String(value ?? "—"))}</span>;
}

// ---------------------------------------------------------------------------
// Pure presentational subcomponents (exported for tests)
// ---------------------------------------------------------------------------

/**
 * One transcript entry. Per the design brief the two roles get asymmetric
 * treatments: user turns are right-aligned bubbles (one grey step below the
 * canvas, 24px radius with a squared bottom-right corner, capped at
 * min(680px, 78%)); assistant turns are no bubble — plain text directly on
 * the canvas at full column width.
 */
export function ChatMessageBubble({
	message,
	showExecutionLink = true,
	latest = false,
	context,
	workspaceId,
	runActive = false,
	onRegenerate,
	regenerateDisabled = false,
}: {
	message: HomeMessage;
	/** Set only on the latest assistant message; re-sends the prior user message. */
	onRegenerate?: () => void;
	regenerateDisabled?: boolean;
	showExecutionLink?: boolean;
	latest?: boolean;
	context?: ChatContext;
	workspaceId?: string;
	/** The message's run (or a run it delegated to) is still active. */
	runActive?: boolean;
}) {
	useOsFormattingPreferences();
	const isUser = message.role === "user";
	const author = message.metadata?.author as
		| Record<string, unknown>
		| undefined;
	const seat = BrowserAgentSeatSchema.safeParse(author?.browserAgentSeat);
	const decoded = decodeChatContext(message.content);
	const structuredResult = directReadResult(message);
	const readFailure = directReadError(message);
	const emptyLabel = emptyMessageLabel(message, runActive);
	// The server blanks Home prose that only restates its delegation card
	// ("On it — delegating to …"). The card already shows that state, so an
	// empty-text label here would read as a second, stuck reply.
	if (
		!isUser &&
		!decoded.content &&
		(message.metadata?.homeNarration ??
			asRecord(message.metadata?.metadata)?.homeNarration) != null &&
		!message.attachments?.length &&
		structuredResult === null &&
		!readFailure &&
		chatWidgetTargetsFromMetadata(message.metadata).length === 0
	) {
		return null;
	}
	return (
		<li
			data-chat-find-id={message.id}
			data-role={message.role}
			className={cn(
				"group/message flex w-full min-w-0 max-w-full",
				isUser ? "justify-end" : "justify-start",
			)}
		>
			<div
				className={cn(
					"flex min-w-0 flex-col gap-1",
					isUser ? "chat-user-bubble bg-kumo-fill" : "max-w-full py-0.5",
				)}
			>
				{isUser && seat.success ? (
					<Text role="label" tone="secondary">
						{`${seat.data.displayName} (agent for ${seat.data.representedUserName})`}
					</Text>
				) : null}
				{decoded.context &&
				!(
					(decoded.context.kind === "workspace" &&
						decoded.context.id === workspaceId) ||
					(decoded.context.kind === context?.kind &&
						decoded.context.id === context.id)
				) ? (
					<Badge variant="outline" className="w-fit gap-1.5">
						<FolderSimple size={13} aria-hidden />
						{decoded.context.kind}: {decoded.context.label}
					</Badge>
				) : null}
				{decoded.content ? (
					isUser ? (
						<ChatMarkdown content={decoded.content} preserveLineBreaks />
					) : (
						<StructuredChatContent content={decoded.content} />
					)
				) : (
					<Text role="label" tone="secondary" className="m-0">
						{emptyLabel}
					</Text>
				)}
				{structuredResult !== null ? (
					<Surface className="mt-2 p-3">
						<StructuredReadResult value={structuredResult} />
					</Surface>
				) : null}
				<HomeToolResult
					conversationId={message.conversationId}
					reference={
						message.metadata?.directReadResultReference ??
						asRecord(message.metadata?.metadata)?.directReadResultReference
					}
				/>
				{readFailure ? (
					<Alert
						variant="destructive"
						className="mt-2"
						title={
							readFailure.kind === "connection_required"
								? "Connection required"
								: "Connected app read failed"
						}
						description={
							readFailure.retryable
								? "This failure is safe to retry with the same request."
								: "Review the connection or tool policy before trying again."
						}
						action={
							readFailure.connectProviderId && (
								<Button
									size="sm"
									variant="outline"
									render={
										<Link
											href={`/admin/connections?status=used&connect=${encodeURIComponent(readFailure.connectProviderId)}`}
										/>
									}
								>
									Connect app
								</Button>
							)
						}
					/>
				) : null}
				<Text
					as="span"
					role="label"
					tone="secondary"
					className={cn(
						"flex flex-wrap items-center gap-2 tabular-nums",
						isUser && "justify-end",
					)}
				>
					<time
						dateTime={message.createdAt}
						title={absoluteTime(message.createdAt)}
					>
						{relativeTime(message.createdAt)}
					</time>
					{message.status === "failed" ? (
						<span className="text-kumo-danger">failed</span>
					) : null}
					{message.status === "canceled" ? <span>canceled</span> : null}
					{!isUser ? (
						<ChatMessageActions
							content={decoded.content}
							runId={showExecutionLink ? message.runId : undefined}
							latest={latest}
							onRegenerate={onRegenerate}
							regenerateDisabled={regenerateDisabled}
						/>
					) : null}
				</Text>
			</div>
		</li>
	);
}

/**
 * Truthful fallback for durable rows whose useful payload is not prose. The
 * row remains visible because its timestamp and execution link are canonical;
 * only the implementation-residue `(no text)` label is replaced.
 */
function emptyMessageLabel(message: HomeMessage, runActive: boolean): string {
	const attachmentCount = message.attachments?.length ?? 0;
	if (attachmentCount > 0) {
		return `${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}`;
	}
	if (chatWidgetTargetsFromMetadata(message.metadata).length > 0) {
		return "Interactive result attached";
	}
	if (directReadResult(message) !== null)
		return "Connected app result attached";
	if (directReadError(message)) return "Connected app read failed";
	if (message.role === "user") return "Message sent without text";
	if (message.role === "tool") return "Tool result recorded";
	if (message.role === "runtime") return "Execution update recorded";
	if (message.role === "system") return "System context recorded";
	if (message.status === "failed") {
		return "Response failed before text was produced";
	}
	if (message.status === "canceled") {
		return "Response canceled before text was produced";
	}
	// A row can read completed while its run, or a run it delegated to, still
	// works: only a terminal run has finished without a written response.
	if (
		message.status === "pending" ||
		message.status === "streaming" ||
		runActive
	) {
		return "Response is still being prepared";
	}
	return message.runId
		? "Execution completed without a written response"
		: "No written response";
}

/** MCP Apps returned with a durable assistant turn, rendered in Kumo chat chrome. */
export function ChatMessageWidgets({
	message,
	onFollowUp,
}: {
	message: HomeMessage;
	onFollowUp?: (message: string) => void;
}) {
	if (message.role !== "assistant") return null;
	const targets = chatWidgetTargetsFromMetadata(message.metadata);
	if (targets.length === 0) return null;

	return (
		<>
			{targets.map((target) => (
				<li
					key={target.resourceUri}
					data-slot="mcp-app-widget"
					className="flex min-w-0 max-w-full justify-start overflow-hidden"
				>
					<div className="min-w-0 max-w-full flex-1 overflow-hidden">
						<WidgetFrame
							appSlug={target.appSlug}
							resourceUri={target.resourceUri}
							title={`${target.appSlug} app`}
							toolInput={target.toolInput}
							toolResult={target.toolResult}
							onFollowUp={onFollowUp}
						/>
					</div>
				</li>
			))}
		</>
	);
}

/**
 * Keep the detached-scroll affordance in its own row between the scrollport
 * and composer so it cannot cover cards while the user reads the thread.
 */
export function JumpToLatestControl({
	visible,
	onJump,
}: {
	visible: boolean;
	onJump: () => void;
}) {
	if (!visible) return null;

	return (
		<div
			data-slot="jump-to-latest-control"
			className="pointer-events-none flex shrink-0 justify-center py-1"
		>
			<Button
				aria-label="Jump to latest"
				size="icon-sm"
				variant="outline"
				className="pointer-events-auto !rounded-full bg-kumo-base shadow-tedix-floating"
				icon={<ArrowDown aria-hidden="true" size={16} />}
				onClick={onJump}
			/>
		</div>
	);
}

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
