import { Check, Robot, Warning } from "@phosphor-icons/react";
import type { ChatPartStatus } from "@tedix/api-contract/schemas/workspace-chat-part";
import { useState } from "react";
import { Button, buttonVariants } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { ChatCard } from "@/components/workspace-chat-card";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import type { ChatTurnPart } from "@/lib/workspace-chat-state-types";

const STATUS: Record<ChatPartStatus, string> = {
	working: "Working",
	waiting: "Waiting for your approval. Open its chat to decide.",
	done: "Finished. The answer is in this chat.",
	failed: "Did not finish",
	stopped: "Stopped",
};

/** The part of a message a named tedi works on in a chat of its own. */
export function ChatPartCard({
	part: { part, status, step },
	onStop,
}: {
	part: ChatTurnPart;
	/** Missing for someone who can only read the chat. */
	onStop?: (turnId: string) => void;
}) {
	const [stopping, setStopping] = useState(false);
	const live = status === "working" || status === "waiting";
	return (
		<ChatCard
			data-slot="chat-part-card"
			attention={status === "waiting"}
			icon={
				status === "working" ? (
					<Loader aria-label="Working" size={15} />
				) : status === "done" ? (
					<Check size={15} className="text-kumo-success" />
				) : status === "failed" ? (
					<Warning size={15} className="text-kumo-warning" />
				) : (
					<Robot size={15} />
				)
			}
			title={part.name}
			meta={
				<span role="status">
					{status === "working" && step
						? `Working · ${sanitizeUntrustedText(step)}`
						: STATUS[status]}
				</span>
			}
			actions={
				<>
					<Link
						className={buttonVariants({ variant: "outline", size: "sm" })}
						href={`/chat?${new URLSearchParams({
							workspace: part.workspaceId,
							conversation: tediChatConversationId(
								part.workspaceId,
								part.conversationId,
							),
						})}`}
					>
						Open its chat
					</Link>
					{live && onStop ? (
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={stopping}
							onClick={() => {
								setStopping(true);
								onStop(part.turnId);
								// The card changes when the tedi has stopped; a lost
								// request can be sent again.
								setTimeout(() => setStopping(false), 5_000);
							}}
						>
							{stopping ? "Stopping…" : "Stop"}
						</Button>
					) : null}
				</>
			}
		>
			<Text
				as="p"
				role="caption"
				className="m-0 line-clamp-4 whitespace-pre-wrap [overflow-wrap:anywhere]"
			>
				{sanitizeUntrustedText(part.request)}
			</Text>
		</ChatCard>
	);
}
