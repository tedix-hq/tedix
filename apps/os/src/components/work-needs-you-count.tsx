import { needsYouLabel, needsYouText, useNeedsYou } from "@/lib/use-needs-you";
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
	const { count, more } = useNeedsYou();
	if (count === 0) return null;
	const text = needsYouText(count, more);
	return (
		<span className="ml-auto group-data-[state=collapsed]/sidebar:hidden">
			<Badge
				variant="warning"
				className="tabular-nums"
				aria-label={text}
				title={text}
			>
				{needsYouLabel(count, more)}
			</Badge>
		</span>
	);
}
