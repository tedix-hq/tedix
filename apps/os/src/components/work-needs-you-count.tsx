import { needsYouLabel, useNeedsYou } from "@/lib/use-needs-you";
import { WORK_COUNT_DEFINITIONS } from "@/lib/work-counts";
import { Badge } from "@/components/kumo/badge";

/** A request from your own agent session that waits on you. */
export function isRequestWaitingOnYou(row: {
	status: string;
	evidence?: string | null;
}): boolean {
	return (
		row.status === "waiting_on_user" &&
		!row.evidence?.startsWith("/work/interactions/")
	);
}

/** The sidebar badge next to Work. */
export function WorkNeedsYouCount() {
	const { count, more, ready } = useNeedsYou();
	if (!ready || count === 0) return null;
	return (
		<span className="ml-auto group-data-[state=collapsed]/sidebar:hidden">
			<Badge
				variant="warning"
				className="tabular-nums"
				aria-label={`${needsYouLabel(count, more)} decisions waiting`}
				title={WORK_COUNT_DEFINITIONS.decisions}
			>
				{needsYouLabel(count, more)}
			</Badge>
		</span>
	);
}
