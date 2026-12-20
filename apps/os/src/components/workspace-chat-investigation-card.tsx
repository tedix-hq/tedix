import { MagnifyingGlass } from "@phosphor-icons/react";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ChatCard } from "@/components/workspace-chat-card";
import type { ChatInvestigationBlock } from "@/lib/workspace-chat-state-types";

/**
 * A background investigation that did not start, with the reason Tedix
 * checked. The read-only search appears only when the server offered it;
 * choosing it is sent once and the object starts at most one reply.
 */
export function InvestigationBlockCard({
	block,
	onSelect,
}: {
	block: ChatInvestigationBlock;
	/** Absent for viewers who did not ask, or while chat is offline. */
	onSelect?: (offerId: string) => boolean;
}) {
	const [sent, setSent] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const { offer, selection } = block;
	const source = offer?.workspace
		? `checkout ${offer.workspace}`
		: "its repository";
	return (
		<ChatCard
			data-testid="workspace-chat-investigation-blocked"
			icon={<MagnifyingGlass />}
			title="Background search didn't start"
			meta="Nothing is running, so no later result will arrive."
			actions={
				offer && onSelect && !selection ? (
					<Button
						size="sm"
						variant="outline"
						loading={sent}
						disabled={sent}
						onClick={() => {
							setSent(true);
							setError(null);
							if (!onSelect(offer.offerId)) {
								setSent(false);
								setError(
									"Chat is disconnected, so the search didn't start. Try again when it reconnects.",
								);
							}
						}}
						data-testid="workspace-chat-investigation-read-only"
					>
						Search files read-only
					</Button>
				) : undefined
			}
		>
			<Text role="body">{block.reason}</Text>
			{offer && !selection ? (
				<Text role="caption" tone="secondary">
					{`Searches file names and reads one file on ${offer.machine} in ${source}. It runs no commands and changes no files or permissions.`}
				</Text>
			) : null}
			{selection?.status === "started" ? (
				<Text role="caption" tone="secondary">
					Read-only search started. Its answer follows below.
				</Text>
			) : null}
			{selection?.status === "refused" || error ? (
				<Alert variant="destructive">
					<AlertDescription>{selection?.message ?? error}</AlertDescription>
				</Alert>
			) : null}
		</ChatCard>
	);
}
