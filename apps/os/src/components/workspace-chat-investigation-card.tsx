import { MagnifyingGlass } from "@phosphor-icons/react";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ChatCard } from "@/components/workspace-chat-card";
import type {
	ChatInvestigationBlock,
	ChatTurn,
} from "@/lib/workspace-chat-state-types";

const searchStatusText = {
	starting: "Starting the read-only search…",
	started: "Search started. Its reply follows below.",
	running: "Search started. Its reply follows below.",
	retrying: "Retrying the read-only search…",
	done: "Reply ready.",
	error: "The read-only search stopped.",
	cancelled: "The read-only search was stopped.",
	waiting: "The read-only search is paused.",
	refused: "The read-only search couldn't start.",
};

export function InvestigationBlockCard({
	block,
	replyStatus,
	onSelect,
}: {
	block: ChatInvestigationBlock;
	replyStatus?: ChatTurn["status"];
	/** Absent for viewers who did not ask, or while chat is offline. */
	onSelect?: (offerId: string) => boolean;
}) {
	const [sent, setSent] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const { offer, selection } = block;
	const searchStatus =
		(replyStatus === "partial" ? undefined : replyStatus) ??
		selection?.status ??
		(sent ? "starting" : undefined);
	if (searchStatus) {
		return (
			<ChatCard
				data-testid="workspace-chat-investigation-search"
				icon={<MagnifyingGlass />}
				title="Read-only file search"
				meta={searchStatusText[searchStatus]}
			>
				{searchStatus === "refused" && selection?.message ? (
					<Alert variant="destructive">
						<AlertDescription>{selection.message}</AlertDescription>
					</Alert>
				) : null}
			</ChatCard>
		);
	}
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
				offer && onSelect ? (
					<Button
						size="sm"
						variant="outline"
						onClick={() => {
							setError(null);
							if (onSelect(offer.offerId)) {
								setSent(true);
							} else {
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
			{offer ? (
				<Text role="caption" tone="secondary">
					{`Searches file names and reads one file on ${offer.machine} in ${source}. It runs no commands and changes no files or permissions.`}
				</Text>
			) : null}
			{error ? (
				<Alert variant="destructive">
					<AlertDescription>{error}</AlertDescription>
				</Alert>
			) : null}
		</ChatCard>
	);
}
