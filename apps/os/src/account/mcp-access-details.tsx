import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { CaretRight } from "@phosphor-icons/react";
import type { ReactNode } from "react";

export function organizationList(
	ids: readonly string[],
	organizationNames: Record<string, string>,
) {
	return ids.map((id) => organizationNames[id] ?? id).join(", ") || "None";
}

export function McpAccessDetails({
	label,
	clientId,
	mcpServerId,
	children,
}: {
	label: string;
	clientId: string;
	mcpServerId: string;
	children?: ReactNode;
}) {
	return (
		<Collapsible>
			<CollapsibleTrigger className="group/disclosure">
				<CaretRight
					size={14}
					aria-hidden
					className="shrink-0 transition-transform group-data-[panel-open]/disclosure:rotate-90 motion-reduce:transition-none"
				/>
				{label}
			</CollapsibleTrigger>
			<CollapsibleContent keepMounted>
				<div className="grid gap-1 pt-2">
					<Text role="caption" className="break-all">
						Application ID: {clientId}
					</Text>
					<Text role="caption" className="break-all">
						MCP resource: {mcpServerId}
					</Text>
					{children}
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}
