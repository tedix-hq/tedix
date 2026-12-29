import type { ReactNode } from "react";
import { Paperclip } from "@phosphor-icons/react";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";

export function ChatFileDisclosure({
	count,
	children,
}: {
	count: number;
	children: ReactNode;
}) {
	if (count <= 5) return children;
	return (
		<Collapsible className="min-w-0 max-w-full">
			<CollapsibleDefaultTrigger>
				<span className="inline-flex items-center gap-1 whitespace-nowrap">
					<Paperclip aria-hidden size={16} />
					{count} files
				</span>
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<div className="max-h-[min(16rem,30dvh)] overflow-y-auto p-0.5">
					{children}
				</div>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
