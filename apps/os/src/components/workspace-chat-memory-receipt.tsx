import type { WorkspaceChatMemoryReceipt as Receipt } from "@tedix/api-contract/schemas/memory-revision";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";

export function WorkspaceChatMemoryReceipt({
	receipt,
	onInspect,
}: {
	receipt?: Receipt;
	onInspect?: (command: string) => void;
}) {
	if (!receipt || !("revisionId" in receipt)) {
		return (
			<Text as="p" role="caption" tone="secondary" className="m-0">
				{receipt?.status === "pending"
					? "Waiting for review in Brief. This lesson is not used as memory yet."
					: receipt?.status === "no_change"
						? "No workspace memory change."
						: "Workspace memory save unconfirmed."}
			</Text>
		);
	}

	const target = `${receipt.revisionId} from ${receipt.sourceId}`;
	const inspect = `Show workspace memory ${target}`;
	const undo = `${receipt.status === "retired" ? "Restore" : "Undo"} workspace memory ${target}`;
	return (
		<div className="grid min-w-0 gap-1" aria-label="Workspace memory receipt">
			<Text as="p" role="caption" className="m-0">
				{receipt.status === "retired"
					? "Removed from workspace recall."
					: "Saved to workspace memory."}
			</Text>
			<div className="flex flex-wrap items-start gap-x-3">
				{onInspect && (
					<Button
						size="sm"
						variant="outline"
						onClick={() => onInspect(inspect)}
					>
						Open memory entry
					</Button>
				)}
				<Collapsible className="min-w-0 max-w-full">
					<CollapsibleDefaultTrigger>
						{receipt.status === "retired" ? "How to restore" : "How to undo"}
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<Text as="p" role="caption" className="m-0 wrap-anywhere">
							Send this in chat: <code>{undo}</code>
						</Text>
					</CollapsibleDefaultContent>
				</Collapsible>
			</div>
		</div>
	);
}
