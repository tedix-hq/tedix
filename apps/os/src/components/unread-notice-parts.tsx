import { CaretDown } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";

export function AgentFileChanges({
	count,
	example,
	children,
}: {
	count: number;
	example?: string;
	children: ReactNode;
}) {
	return (
		<Collapsible>
			<CollapsibleTrigger className="group/agent-files w-full justify-between rounded-none px-4 py-2">
				<span className="min-w-0 flex-1 text-left">
					{count} file {count === 1 ? "change" : "changes"} by agents
					{example && (
						<span className="block truncate text-kumo-subtle type-tedix-caption group-aria-expanded/agent-files:hidden">
							{example}
						</span>
					)}
				</span>
				<CaretDown
					aria-hidden
					className="shrink-0 group-aria-expanded/agent-files:rotate-180 motion-safe:transition-transform"
					size={14}
				/>
			</CollapsibleTrigger>
			<CollapsibleContent>{children}</CollapsibleContent>
		</Collapsible>
	);
}

export function UnreadRefreshWarning({
	className,
	retrying,
	onRetry,
}: {
	className?: string;
	retrying: boolean;
	onRetry: () => void;
}) {
	return (
		<Alert
			className={className}
			role="status"
			variant="warning"
			description="Unread items could not be refreshed."
			action={
				<Button
					disabled={retrying}
					onClick={onRetry}
					size="sm"
					variant="outline"
				>
					Try again
				</Button>
			}
		/>
	);
}
