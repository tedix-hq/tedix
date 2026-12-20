import { EnvelopeSimple } from "@phosphor-icons/react";
import {
	useInfiniteQuery,
	useMutation,
	useMutationState,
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
import type { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { tediEmailInboxQueryOptions } from "@/lib/query-options/tedis";
import { sentenceCase, useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import { formatRecipient } from "@/components/mailbox-address-card";
import { ThreadMessages } from "@/components/mailbox-thread-messages";

type InboxThread = Awaited<
	ReturnType<typeof osApi.tediEmail.listInbox>
>["threads"][number];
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
