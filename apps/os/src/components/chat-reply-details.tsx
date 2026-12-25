import type { ReactNode } from "react";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";

/** The closed end of a reply: release IDs, paths and test output. */
export function ChatReplyDetails({ children }: { children: ReactNode }) {
	return (
		<Collapsible data-slot="chat-reply-details">
			<CollapsibleDefaultTrigger className="min-h-6 py-0 text-kumo-subtle type-tedix-caption">
				Details
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<div className="min-w-0 text-kumo-subtle type-tedix-caption [overflow-wrap:anywhere]">
					{children}
				</div>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
