import { useMutation, useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { formatRecipient } from "@/components/mailbox-address-card";
import { AttachmentFiling } from "@/components/mailbox-attachment-filing";
import { ViewOriginal } from "@/components/tedi-mailbox-original";
import { TediMailboxReply } from "@/components/tedi-mailbox-reply";
import { osApi } from "@/lib/api";
import { formatBytes, useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { tediEmailThreadQueryOptions } from "@/lib/query-options/tedis";
import { absoluteTime } from "@/lib/time";

type ThreadMessage = Awaited<
	ReturnType<typeof osApi.tediEmail.readThread>
>["messages"][number];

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

export function ThreadMessages({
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
			{thread.data?.messages.some(
				(message) =>
					message.direction === "inbound" && message.attachments?.length,
			) && <AttachmentFiling tediId={tediId} threadId={threadId} />}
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
