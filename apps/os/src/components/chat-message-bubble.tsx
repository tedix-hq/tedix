import { ChatFileIcon } from "./output-workshop";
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
import { UserBubble } from "./chat-user-message";
import { StartSideChatButton } from "./start-side-chat-button";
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
import {
	PendingWorkReviewNotice,
	pendingWorkReviewOfMessage,
} from "@/components/pending-work-review-notice";
import { Alert } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { chatWidgetTargetsFromMetadata } from "@/lib/chat-widget-targets";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";

/**
 * One transcript entry. User turns are the sent message workspace chat shows; assistant
 * turns render directly on the canvas at full column width.
 */
export function ChatMessageBubble({
	message,
	searchMatch,
	showExecutionLink = true,
	latest = false,
	context,
	workspaceId,
	runActive = false,
	onRegenerate,
	regenerateDisabled = false,
	onStartSideChat,
}: {
	message: HomeMessage;
	searchMatch?: boolean;
	/** Set only on the latest assistant message; re-sends the prior user message. */
	onRegenerate?: () => void;
	regenerateDisabled?: boolean;
	showExecutionLink?: boolean;
	latest?: boolean;
	context?: ChatContext;
	workspaceId?: string;
	/** The message's run (or a run it delegated to) is still active. */
	runActive?: boolean;
	/** Offered on a person's own message, beside Copy. */
	onStartSideChat?: (text: string) => void;
}) {
	useOsFormattingPreferences();
	const author = message.metadata?.author as
		| Record<string, unknown>
		| undefined;
	const seat = BrowserAgentSeatSchema.safeParse(author?.browserAgentSeat);
	const decoded = decodeChatContext(message.content);
	const contextBadge =
		decoded.context &&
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
		) : null;
	if (message.role === "user") {
		const files = message.attachments?.length ? (
			<SentFiles files={message.attachments} />
		) : null;
		const seatLabel = seat.success ? (
			<Text role="label" tone="secondary">
				{`${seat.data.displayName} (agent for ${seat.data.representedUserName})`}
			</Text>
		) : null;
		const empty =
			!decoded.content && !files ? (
				<Text role="label" tone="secondary" className="m-0">
					{emptyMessageLabel(message, runActive)}
				</Text>
			) : null;
		return (
			<li
				data-chat-find-id={message.id}
				data-chat-search-match={searchMatch || undefined}
				data-role={message.role}
				className="w-full min-w-0 max-w-full data-chat-search-match:rounded-lg data-chat-search-match:outline-2 data-chat-search-match:outline-kumo-brand"
			>
				<UserBubble
					text={decoded.content}
					sentAt={Date.parse(message.createdAt)}
					files={files}
					header={
						seatLabel || contextBadge || empty ? (
							<>
								{seatLabel}
								{contextBadge}
								{empty}
							</>
						) : null
					}
					actions={
						onStartSideChat && decoded.content ? (
							<StartSideChatButton
								onClick={() => onStartSideChat(decoded.content)}
							/>
						) : null
					}
					status={
						message.status === "failed" ? (
							<span className="type-tedix-label text-kumo-danger">Failed</span>
						) : message.status === "canceled" ? (
							<span className="type-tedix-label text-kumo-subtle">
								Canceled
							</span>
						) : null
					}
				/>
			</li>
		);
	}
	const structuredResult = directReadResult(message);
	const readFailure = directReadError(message);
	const ownKeyFallback = ownKeyFallbackOfMessage(
		message.metadata?.ownKeyFallback ??
			asRecord(message.metadata?.metadata)?.ownKeyFallback,
	);
	const pendingWorkReview = pendingWorkReviewOfMessage(
		message.metadata?.pendingWorkReview ??
			asRecord(message.metadata?.metadata)?.pendingWorkReview,
	);
	const emptyLabel = emptyMessageLabel(message, runActive);
	// The server blanks Home prose that only restates its delegation card
	// ("On it — delegating to …"). The card already shows that state, so an
	// empty-text label here would read as a second, stuck reply.
	if (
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
			data-chat-search-match={searchMatch || undefined}
			data-role={message.role}
			className="group/message flex w-full min-w-0 max-w-full justify-start data-chat-search-match:rounded-lg data-chat-search-match:outline-2 data-chat-search-match:outline-kumo-brand"
		>
			<div className="flex min-w-0 max-w-full flex-col gap-1 py-0.5">
				{contextBadge}
				{decoded.content ? (
					latest &&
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
				{pendingWorkReview ? (
					<PendingWorkReviewNotice review={pendingWorkReview} />
				) : null}
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="flex flex-wrap items-center gap-2 tabular-nums"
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
					<ChatMessageActions
						content={decoded.content}
						runId={showExecutionLink ? message.runId : undefined}
						latest={latest}
						onRegenerate={onRegenerate}
						regenerateDisabled={regenerateDisabled}
					/>
				</Text>
			</div>
		</li>
	);
}

/** A sent message's files: the picture when its bytes came along, else its name. */
function SentFiles({
	files,
}: {
	files: NonNullable<HomeMessage["attachments"]>;
}) {
	return (
		<ul
			aria-label="Message files"
			className="m-0 grid list-none justify-items-end gap-1 p-0"
		>
			{files.map((file, index) => (
				<li key={index}>
					{file.type === "image" && file.content.startsWith("data:") ? (
						<img
							alt={file.fileName}
							className="workspace-chat-image-preview"
							src={file.content}
						/>
					) : (
						<span className="inline-flex items-center gap-1">
							<ChatFileIcon title={file.fileName} />
							<Text as="span" role="caption">
								{file.fileName}
							</Text>
						</span>
					)}
				</li>
			))}
		</ul>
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
