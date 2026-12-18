import { TediMailboxReply } from "@/components/tedi-mailbox-reply";
import { ViewOriginal } from "@/components/tedi-mailbox-original";
import { EnvelopeSimple } from "@phosphor-icons/react";
import {
	useInfiniteQuery,
	useMutation,
	useMutationState,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import {
	tediEmailInboxQueryOptions,
	tediEmailThreadQueryOptions,
} from "@/lib/query-options/tedis";
import {
	formatBytes,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import { formatRecipient } from "@/components/mailbox-address-card";

type InboxThread = Awaited<
	ReturnType<typeof osApi.tediEmail.listInbox>
>["threads"][number];
type ThreadMessage = Awaited<
	ReturnType<typeof osApi.tediEmail.readThread>
>["messages"][number];
type InboxFilter = NonNullable<
	Parameters<typeof tediEmailInboxQueryOptions>[1]
>;

export const THREAD_STATUS_VARIANTS: Record<
	InboxThread["status"],
	BadgeVariant
> = { open: "primary", archived: "secondary", spam: "error" };

const INBOX_FILTERS: readonly { value: InboxFilter; label: string }[] = [
	{ value: "open", label: "Open" },
	{ value: "archived", label: "Archived" },
	{ value: "spam", label: "Spam" },
	{ value: "all", label: "All" },
];

const ATTACHMENT_DOWNLOAD_LIMIT = 2_000_000;

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function AttachmentList({
	tediId,
	attachments,
}: {
	tediId: string;
	attachments: ThreadMessage["attachments"];
}) {
	const download = useMutation({
		mutationFn: async (
			attachment: NonNullable<ThreadMessage["attachments"]>[number],
		) => {
			const result = await osApi.tediEmail.getAttachment({
				tediId,
				attachmentId: attachment.id,
				maxBytes: ATTACHMENT_DOWNLOAD_LIMIT,
			});
			if (result.truncated || result.contentBase64 == null) {
				throw new Error("This attachment is too large to download here.");
			}
			const blob = new Blob([base64ToBytes(result.contentBase64)], {
				type:
					result.contentType ??
					attachment.contentType ??
					"application/octet-stream",
			});
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = attachment.filename ?? "attachment";
			document.body.appendChild(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 10_000);
		},
		onError: (error) => toast.error(errorMessage(error)),
	});
	if (!attachments || attachments.length === 0) return null;
	return (
		<ul className="space-y-1 pt-1" aria-label="Attachments">
			{attachments.map((attachment) => {
				const tooLarge = (attachment.size ?? 0) > ATTACHMENT_DOWNLOAD_LIMIT;
				return (
					<li
						key={attachment.id}
						className="flex flex-wrap items-center justify-between gap-2"
					>
						<Text role="caption" className="break-all">
							{attachment.filename ?? "Unnamed attachment"}
							{attachment.size != null
								? ` (${formatBytes(attachment.size)})`
								: ""}
						</Text>
						<Button
							variant="secondary"
							size="sm"
							disabled={tooLarge || !attachment.r2Key || download.isPending}
							onClick={() => download.mutate(attachment)}
						>
							{tooLarge ? "Too large" : "Download"}
						</Button>
					</li>
				);
			})}
		</ul>
	);
}

function ThreadMessages({
	tediId,
	threadId,
}: {
	tediId: string;
	threadId: string;
}) {
	useOsFormattingPreferences();
	const thread = useQuery(tediEmailThreadQueryOptions(tediId, threadId));
	if (thread.isPending) return <ListSkeleton rows={2} rowClassName="h-16" />;
	return (
		<div className="space-y-2">
			{thread.isError && (
				<LoadError
					title="Could not load this thread"
					error={thread.error}
					onRetry={() => void thread.refetch()}
					retrying={thread.isFetching}
					className="[overflow-wrap:anywhere]"
				/>
			)}
			{thread.isSuccess && thread.data.messages.length === 0 && (
				<Text tone="secondary">No messages in this thread.</Text>
			)}
			<ol className="space-y-2" aria-label="Thread messages">
				{thread.data?.messages.map((message: ThreadMessage) => (
					<li key={message.id}>
						<Surface className="space-y-1 p-3">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<Text role="label">
									{message.direction === "outbound"
										? `To ${message.to.map(formatRecipient).join(", ")}`
										: `${message.from ? "From " : ""}${formatRecipient(message.from)}`}
								</Text>
								<Text role="caption" tone="secondary">
									{(message.receivedAt ?? message.sentAt)
										? absoluteTime(
												(message.receivedAt ?? message.sentAt) as string,
											)
										: ""}
								</Text>
							</div>
							<Text role="body" className="whitespace-pre-wrap break-words">
								{message.textBody ?? message.bodyPreview ?? "(no text body)"}
							</Text>
							<AttachmentList
								tediId={tediId}
								attachments={message.attachments}
							/>
							<ViewOriginal tediId={tediId} messageId={message.id} />
						</Surface>
					</li>
				))}
			</ol>
			{thread.isSuccess && (
				<TediMailboxReply
					tediId={tediId}
					threadId={threadId}
					messages={thread.data.messages}
				/>
			)}
		</div>
	);
}

export function InboxCard({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const queryClient = useQueryClient();
	const [filter, setFilter] = useState<InboxFilter>("open");
	const [openThreadId, setOpenThreadId] = useState<string | null>(null);
	const inbox = useInfiniteQuery(tediEmailInboxQueryOptions(tediId, filter));
	const threads = inbox.data?.pages.flatMap((page) => page.threads) ?? [];

	const mark = useMutation({
		...osQuery.tediEmail.mark.mutationOptions(),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tediEmail() }),
		onError: (error) =>
			toast.error(errorMessage(error, "Could not update the thread")),
	});
	const pendingMarks = useMutationState({
		filters: {
			mutationKey: osQuery.tediEmail.mark.mutationKey(),
			exact: true,
			status: "pending",
		},
		select: (mutation) => mutation.state.variables as typeof mark.variables,
	});

	return (
		<Card>
			<CardHeader>
				<CardTitle>Inbox</CardTitle>
				<CardDescription>
					Mail this tedi has received. Open a thread to read its messages.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				<SegmentedControl
					ariaLabel="Inbox filter"
					value={filter}
					onValueChange={(value) => {
						setFilter(value);
						setOpenThreadId(null);
					}}
					options={INBOX_FILTERS}
					compact
				/>

				{inbox.isPending && <ListSkeleton rows={3} rowClassName="h-14" />}
				{inbox.isError && !inbox.isFetchNextPageError && (
					<LoadError
						title="The inbox is unavailable"
						error={inbox.error}
						onRetry={() => void inbox.refetch()}
						retrying={inbox.isFetching}
						className="[overflow-wrap:anywhere]"
					/>
				)}
				{inbox.isSuccess && threads.length === 0 && (
					<Empty>
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<EnvelopeSimple aria-hidden />
							</EmptyMedia>
							<EmptyTitle>Nothing here</EmptyTitle>
							<EmptyDescription>
								No {filter === "all" ? "" : `${filter} `}threads yet.
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				)}
				{threads.length > 0 && (
					<ul className="space-y-2" aria-label="Inbox threads">
						{threads.map((thread) => {
							const expanded = openThreadId === thread.id;
							const busy = pendingMarks.some(
								(mark) =>
									mark?.tediId === tediId && mark.threadId === thread.id,
							);
							const sender = formatRecipient(
								thread.latestMessage?.direction === "inbound"
									? thread.latestMessage.from
									: (thread.participants?.[0] ?? thread.latestMessage?.from),
							);
							return (
								<li key={thread.id} data-thread-id={thread.id}>
									<Surface className="space-y-2 p-3">
										<Button
											variant="ghost"
											multiline
											type="button"
											className="w-full justify-between text-left"
											aria-expanded={expanded}
											onClick={() => {
												setOpenThreadId(expanded ? null : thread.id);
												if (!expanded && thread.unreadCount > 0) {
													mark.mutate({
														tediId,
														threadId: thread.id,
														read: true,
													});
												}
											}}
										>
											<div className="min-w-0 space-y-0.5">
												<div className="flex flex-wrap items-center gap-2">
													<Text
														role="body"
														weight={
															thread.unreadCount > 0 ? "semibold" : "normal"
														}
													>
														{thread.latestMessage?.subject ||
															thread.subjectNorm ||
															"(no subject)"}
													</Text>
													{thread.unreadCount > 0 && (
														<Badge variant="primary">
															{thread.unreadCount} unread
														</Badge>
													)}
													<Badge
														variant={THREAD_STATUS_VARIANTS[thread.status]}
													>
														{sentenceCase(thread.status)}
													</Badge>
													{thread.senderTrust === "untrusted" && (
														<Badge variant="error">Unverified sender</Badge>
													)}
												</div>
												<Text role="caption" tone="secondary">
													{sender}
												</Text>
											</div>
											<Text
												role="caption"
												tone="secondary"
												title={absoluteTime(thread.lastMessageAt)}
											>
												{relativeTime(thread.lastMessageAt)}
											</Text>
										</Button>
										<div className="flex flex-wrap gap-2">
											{thread.unreadCount > 0 && (
												<Button
													variant="ghost"
													size="sm"
													disabled={busy}
													onClick={() =>
														mark.mutate({
															tediId,
															threadId: thread.id,
															read: true,
														})
													}
												>
													Mark read
												</Button>
											)}
											<Button
												variant="ghost"
												size="sm"
												disabled={busy}
												onClick={() =>
													mark.mutate({
														tediId,
														threadId: thread.id,
														archived: thread.status !== "archived",
													})
												}
											>
												{thread.status === "archived" ? "Unarchive" : "Archive"}
											</Button>
											<Button
												variant="ghost"
												size="sm"
												disabled={busy}
												onClick={() =>
													mark.mutate({
														tediId,
														threadId: thread.id,
														spam: thread.status !== "spam",
													})
												}
											>
												{thread.status === "spam" ? "Not spam" : "Mark spam"}
											</Button>
										</div>
										{expanded && (
											<ThreadMessages tediId={tediId} threadId={thread.id} />
										)}
									</Surface>
								</li>
							);
						})}
					</ul>
				)}
				{inbox.isFetchNextPageError && (
					<LoadError
						title="Could not load older threads"
						error={inbox.error}
						onRetry={() => void inbox.fetchNextPage()}
						retrying={inbox.isFetching}
						className="[overflow-wrap:anywhere]"
					/>
				)}
				{inbox.hasNextPage && !inbox.isFetchNextPageError && (
					<Button
						variant="secondary"
						size="sm"
						disabled={inbox.isFetching}
						onClick={() => void inbox.fetchNextPage()}
					>
						{inbox.isFetchingNextPage
							? "Loading older threads…"
							: "Show older threads"}
					</Button>
				)}
			</CardContent>
		</Card>
	);
}
