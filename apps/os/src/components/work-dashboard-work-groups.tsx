import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Meter } from "@/components/kumo/meter";
import { SectionTitle } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import type { osApi } from "@/lib/api";
import { formatCount, formatPercentPoints } from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import { paceLabel } from "@/lib/work-dashboard-metrics";
import { workHref, type WorkHomeSearch } from "@/lib/work-home-search";

export function WorkGroups({
	ungroupedCount,
	ungroupedSearch,
	epicRows,
	epicTotal,
	canExpand,
	showAllEpics,
	setShowAllEpics,
	now,
}: {
	ungroupedCount: number | undefined;
	ungroupedSearch: WorkHomeSearch;
	epicRows: Awaited<ReturnType<typeof osApi.workItems.listCases>>["data"];
	epicTotal: number;
	canExpand: boolean;
	showAllEpics: boolean;
	setShowAllEpics: (show: boolean) => void;
	now: number;
}) {
	return (
		<section aria-labelledby="dash-epics" className="grid gap-2">
			<SectionTitle id="dash-epics">Work groups</SectionTitle>
			{ungroupedCount !== undefined && (
				<Text tone="secondary">
					<Link href={workHref(ungroupedSearch)}>
						{formatCount(ungroupedCount)}{" "}
						{ungroupedCount === 1 ? "open item is" : "open items are"} in no
						work group
					</Link>
				</Text>
			)}
			{epicTotal === 0 ? (
				<Text tone="secondary">No open work groups here.</Text>
			) : (
				<ul className="grid gap-2">
					{epicRows.map((epic) => {
						const {
							finishedItemCount: finished,
							cancelledItemCount: cancelled,
							totalItemCount: eligible,
						} = epic;
						const percent = eligible
							? Math.round((finished / eligible) * 100)
							: 0;
						const allCancelled =
							eligible === 0 && cancelled !== undefined && cancelled > 0;
						const caption =
							cancelled === undefined
								? "Progress unavailable"
								: allCancelled
									? `All ${formatCount(cancelled)} linked items were cancelled`
									: eligible
										? `${finished} of ${eligible} finished, ${cancelled} cancelled (${formatPercentPoints(percent)})`
										: "No Work linked yet";
						const target = epic.targetResolutionAt;
						const pace =
							cancelled !== undefined && target
								? paceLabel(epic.openedAt, target, percent, now)
								: null;
						return (
							<Surface key={epic.id} render={<li />} className="grid gap-1 p-3">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<Link
										variant="record"
										href={`/work/cases/${epic.id}`}
										className="min-w-0"
									>
										{epic.title}
									</Link>
									{pace && <Badge variant={pace.variant}>{pace.label}</Badge>}
								</div>
								{cancelled !== undefined && !allCancelled && (
									<Meter
										label={`${epic.title} progress`}
										hideLabel
										value={percent}
									/>
								)}
								<Text role="caption" tone="secondary">
									{caption}
									{" · "}
									{target
										? `Target ${formatDateTime(new Date(target), { dateStyle: "medium" })}`
										: "No target date"}
								</Text>
							</Surface>
						);
					})}
				</ul>
			)}
			{canExpand ? (
				<div>
					<Button
						variant="secondary"
						className="min-h-11"
						onClick={() => setShowAllEpics(!showAllEpics)}
					>
						{showAllEpics ? "Show fewer" : `Show all ${epicTotal}`}
					</Button>
				</div>
			) : null}
		</section>
	);
}
