import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { PageSection, SectionTitle } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ageLabel, type StuckWorkRow } from "@/lib/work-dashboard-metrics";
import { workStatusDetail } from "@/lib/work-display";
import { LIST_LIMIT, WorkLink } from "./work-dashboard-shared";

export function StuckWork({
	stuckRows,
	stuckReason,
	setStuckReason,
	now,
}: {
	stuckRows: StuckWorkRow[];
	stuckReason: string | undefined;
	setStuckReason: (reason: string | undefined) => void;
	now: number;
}) {
	const stuckCounts = new Map<string, number>();
	for (const row of stuckRows)
		for (const { label } of row.reasons)
			stuckCounts.set(label, (stuckCounts.get(label) ?? 0) + 1);
	const stuckReasons = [...stuckCounts].sort(
		([a, aCount], [b, bCount]) => bCount - aCount || a.localeCompare(b),
	);
	const selectedReason =
		stuckReason && stuckCounts.has(stuckReason) ? stuckReason : undefined;
	const filteredStuckRows = selectedReason
		? stuckRows.filter((row) =>
				row.reasons.some(({ label }) => label === selectedReason),
			)
		: stuckRows;
	return (
		<PageSection aria-labelledby="dash-stuck">
			<SectionTitle id="dash-stuck">Stuck ({stuckRows.length})</SectionTitle>
			{stuckReasons.length > 0 && (
				<div
					role="group"
					aria-label="Stuck reasons"
					className="flex flex-wrap gap-2"
				>
					<Button
						type="button"
						size="sm"
						variant={selectedReason ? "outline" : "secondary"}
						aria-pressed={!selectedReason}
						onClick={() => setStuckReason(undefined)}
					>
						All {stuckRows.length}
					</Button>
					{stuckReasons.map(([label, count]) => (
						<Button
							key={label}
							type="button"
							size="sm"
							variant={selectedReason === label ? "secondary" : "outline"}
							aria-pressed={selectedReason === label}
							onClick={() => setStuckReason(label)}
						>
							{label} {count}
						</Button>
					))}
				</div>
			)}
			{stuckRows.length === 0 ? (
				<Text tone="secondary">Nothing is stuck here.</Text>
			) : (
				<ul className="grid gap-2">
					{filteredStuckRows.slice(0, LIST_LIMIT).map((row) => (
						<Surface key={row.id} render={<li />} className="grid gap-1 p-3">
							<WorkLink id={row.id} title={row.title} />
							<div className="flex flex-wrap items-center gap-1">
								{row.reasons.map((reason) => (
									<Badge
										key={reason.label}
										variant={reasonVariant(reason.label)}
									>
										{reason.label}
									</Badge>
								))}
								<Text role="caption" tone="secondary">
									{[
										row.since && `for ${ageLabel(row.since, now)}`,
										row.tries &&
											`${row.tries} ${row.tries === 1 ? "try" : "tries"}`,
									]
										.filter(Boolean)
										.join(" · ")}
								</Text>
							</div>
							{row.reasons
								.filter((reason) => reason.detail)
								.slice(0, 1)
								.map((reason) => (
									<Text key="detail" role="caption" tone="secondary">
										{reason.detail && workStatusDetail(reason.detail)}
									</Text>
								))}
						</Surface>
					))}
				</ul>
			)}
			{filteredStuckRows.length > LIST_LIMIT && (
				<Text tone="secondary" role="caption">
					{`Showing the ${LIST_LIMIT} stuck longest of ${filteredStuckRows.length}.`}
				</Text>
			)}
		</PageSection>
	);
}

function reasonVariant(label: string): BadgeVariant {
	if (
		label === "Waiting on a person" ||
		label === "Waiting on an agent" ||
		label === "Waiting for approval"
	)
		return "info";
	if (label === "Deferred") return "secondary";
	return "warning";
}
