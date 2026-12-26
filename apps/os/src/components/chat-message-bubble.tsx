import { FolderSimple } from "@phosphor-icons/react";
import { BrowserAgentSeatSchema } from "@tedix/api-contract/schemas/browser-agent-seat";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	directReadError,
	directReadResult,
} from "@/components/chat-direct-read";
import { ChatMarkdown } from "@/components/chat-markdown";
import { ChatInsightReply } from "@/components/chat-insight-reply";
import { MessageCopyButton } from "./workspace-chat-step-detail";
import { ChatMessageActions } from "@/components/chat-message-actions";
import { StructuredChatContent } from "@/components/chat-structured-content";
import { StructuredReadResult } from "@/components/chat-structured-read-result";
import {
	type ChatContext,
	decodeChatContext,
} from "@/components/chat-transcript";
import { HomeToolResult } from "@/components/home-tool-result";
import {
	OwnKeyFallbackNotice,
	ownKeyFallbackOfMessage,
} from "@/components/own-key-fallback-notice";
import { Alert } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { chatWidgetTargetsFromMetadata } from "@/lib/chat-widget-targets";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";

/**
 * One transcript entry. User turns are right-aligned bubbles; assistant
 * turns render directly on the canvas at full column width.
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
	const ownKeyFallback = isUser
		? null
		: ownKeyFallbackOfMessage(
				message.metadata?.ownKeyFallback ??
					asRecord(message.metadata?.metadata)?.ownKeyFallback,
			);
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
					"flex min-w-0 max-w-full flex-col gap-1",
					isUser ? "w-full items-end" : "py-0.5",
				)}
			>
				{/* The time sits under a person's bubble, not inside it. */}
				<div
					className={
						isUser
							? "chat-user-bubble flex flex-col gap-1 bg-kumo-fill"
							: "contents"
					}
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
						) : latest &&
						  message.role === "assistant" &&
						  message.status === "completed" &&
						  decoded.content.includes("/work?") ? (
							<ChatInsightReply key={decoded.content}>
								<StructuredChatContent content={decoded.content} />
							</ChatInsightReply>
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
					{ownKeyFallback ? (
						<OwnKeyFallbackNotice fallback={ownKeyFallback} />
					) : null}
				</div>
				<Text
					as="span"
					role="label"
					tone="secondary"
					className={cn(
						"flex flex-wrap items-center gap-2 tabular-nums",
						isUser && "justify-end pe-1",
						// A sent message shows its time on hover or keyboard focus;
						// touch screens and failed or canceled messages always show it.
						isUser &&
							message.status !== "failed" &&
							message.status !== "canceled" &&
							"opacity-0 transition-opacity group-focus-within/message:opacity-100 group-hover/message:opacity-100 motion-reduce:transition-none coarse:opacity-100",
					)}
				>
					<time
						dateTime={message.createdAt}
						title={absoluteTime(message.createdAt)}
					>
						{relativeTime(message.createdAt)}
					</time>
					{isUser && decoded.content ? (
						<MessageCopyButton text={decoded.content} label="Copy message" />
					) : null}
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
