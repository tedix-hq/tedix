import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import { Skeleton } from "@/components/kumo/skeleton";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { tediEmailTrustedRecipientsQueryOptions } from "@/lib/query-options/tedis";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Recipient = { email: string; name?: string | null };
type ReplyMessage = {
	direction: "inbound" | "outbound";
	from: Recipient;
	to: Recipient[];
	replyTo?: Recipient | null;
};

/** Mirrors the API: the reply goes to the latest inbound sender. */
function replyTarget(messages: readonly ReplyMessage[]): Recipient | null {
	const inbound = [...messages]
		.reverse()
		.find((m) => m.direction === "inbound");
	return inbound ? (inbound.replyTo ?? inbound.from) : null;
}

/** Sending as a tedi needs `integrations:manage`, as the API enforces. */
function usePermission(
	permission: "integrations:manage" | "settings:manage",
): boolean {
	const context = useOsOperationalContext();
	return context.data?.authority.permissions.includes(permission) ?? false;
}

function TrustNoticeContent({ trusted }: { trusted: boolean }) {
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Badge variant={trusted ? "success" : "warning"}>
				{trusted ? "Trusted recipient" : "Not a trusted recipient"}
			</Badge>
			<Text role="caption" tone="secondary">
				{trusted
					? "This tedi may email this address without approval."
					: "This tedi's own replies to this address need approval. Sending here counts as yours."}
			</Text>
		</div>
	);
}

function TrustNotice({ tediId, address }: { tediId: string; address: string }) {
	const recipients = useQuery(tediEmailTrustedRecipientsQueryOptions(tediId));
	const trusted = recipients.data?.recipients.some(
		(r) => !r.revokedAt && r.address.toLowerCase() === address.toLowerCase(),
	);
	return (
		<div className="grid [&>*]:col-start-1 [&>*]:row-start-1">
			{/* Reserve room for the longer notice even when it wraps. */}
			<div className="invisible" aria-hidden="true">
				<TrustNoticeContent trusted={false} />
			</div>
			<div>
				{recipients.isPending ? (
					<Skeleton
						className="h-5 w-36 rounded-full"
						role="status"
						aria-label="Checking recipient trust"
					/>
				) : recipients.isError ? (
					<Text role="caption" tone="secondary">
						Trusted-recipient list unavailable. Your send is the approval.
					</Text>
				) : (
					<div data-testid="reply-trust">
						<TrustNoticeContent trusted={trusted ?? false} />
					</div>
				)}
			</div>
		</div>
	);
}

export function TediMailboxReply({
	tediId,
	threadId,
	messages,
}: {
	tediId: string;
	threadId: string;
	messages: readonly ReplyMessage[];
}) {
	const queryClient = useQueryClient();
	const canSend = usePermission("integrations:manage");
	const canSeeTrust = usePermission("settings:manage");
	const [open, setOpen] = useState(false);
	const [text, setText] = useState("");
	const target = replyTarget(messages);

	const send = useMutation({
		...osQuery.tediEmail.replyEmail.mutationOptions(),
		onSuccess: async (result) => {
			if (!result.sent) {
				toast.error(
					result.reason ?? "The mail service did not accept the reply",
				);
				return;
			}
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.tediEmail(),
			});
			setText("");
			setOpen(false);
			toast.success("Reply sent");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not send reply")),
	});

	if (!canSend || !target) return null;
	if (!open) {
		return (
			<Button variant="secondary" onClick={() => setOpen(true)}>
				Reply
			</Button>
		);
	}
	return (
		<Surface className="space-y-2 p-3" data-testid="thread-reply">
			<Text role="label">
				Reply to{" "}
				{target.name ? `${target.name} <${target.email}>` : target.email} as
				this tedi
			</Text>
			{canSeeTrust && <TrustNotice tediId={tediId} address={target.email} />}
			<Label htmlFor={`reply-${threadId}`}>Message</Label>
			<Textarea
				id={`reply-${threadId}`}
				value={text}
				rows={5}
				onChange={(e) => setText(e.target.value)}
			/>
			<div className="flex gap-2">
				<Button
					disabled={send.isPending || text.trim().length === 0}
					onClick={() => send.mutate({ tediId, threadId, text: text.trim() })}
				>
					{send.isPending ? "Sending…" : "Send reply"}
				</Button>
				<Button variant="ghost" onClick={() => setOpen(false)}>
					Cancel
				</Button>
			</div>
		</Surface>
	);
}
