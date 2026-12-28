import { PageSection, SectionTitle } from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { workActorReference } from "@/lib/work-actor";
import {
	ageLabel,
	attemptModel,
	attemptUsageSoFar,
	minutesBetween,
	type DashboardAttemptRow,
} from "@/lib/work-dashboard-metrics";
import { workPrincipalTooltip, workStatusDetail } from "@/lib/work-display";
import { LIST_LIMIT, WorkLink } from "./work-dashboard-shared";

export function RunningWork({
	runningRows,
	names,
	typical,
	now,
}: {
	runningRows: DashboardAttemptRow[];
	names: ReadonlyMap<string, string>;
	typical: ReadonlyMap<string, number>;
	now: number;
}) {
	return (
		<PageSection aria-labelledby="dash-running">
			<SectionTitle id="dash-running">Running now</SectionTitle>
			{runningRows.length === 0 ? (
				<Text tone="secondary">Nothing is running here.</Text>
			) : (
				<Table scrollLabel="Running Work table">
					<TableHeader>
						<TableRow>
							<TableHead>Work</TableHead>
							<TableHead>Who</TableHead>
							<TableHead>Model</TableHead>
							<TableHead className="text-right">Usage so far</TableHead>
							<TableHead className="text-right">Minutes</TableHead>
							<TableHead className="text-right">Typical</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{runningRows
							.slice(0, LIST_LIMIT * 2)
							.map(({ attempt, workItem }) => {
								const actor = workActorReference(
									attempt.executorType,
									attempt.executorId,
									attempt.metadata,
									attempt.externalSessionKey,
								);
								const minutes = minutesBetween(attempt.startedAt, now);
								const usual = typical.get(workItem.workKind);
								return (
									<TableRow key={attempt.id}>
										<TableCell className="min-w-40 whitespace-normal">
											<WorkLink id={workItem.id} title={workItem.title} />
										</TableCell>
										<TableCell>
											{actor.harness ??
												workPrincipalTooltip(
													attempt.executorType,
													attempt.executorId,
													names,
												)}
										</TableCell>
										<TableCell>
											{attemptModel(attempt.metadata) ?? "—"}
										</TableCell>
										<TableCell className="text-right tabular-nums">
											{attemptUsageSoFar(attempt.metadata) ?? ""}
										</TableCell>
										<TableCell
											className={`text-right tabular-nums ${
												usual !== undefined && minutes > usual * 2
													? "text-kumo-warning"
													: ""
											}`}
										>
											{minutes}
										</TableCell>
										<TableCell className="text-right text-kumo-subtle tabular-nums">
											{usual === undefined ? "—" : usual}
										</TableCell>
									</TableRow>
								);
							})}
					</TableBody>
				</Table>
			)}
		</PageSection>
	);
}

export function LandedWork({
	shownLanded,
	checkWait,
	now,
}: {
	shownLanded: DashboardAttemptRow[];
	checkWait: ReadonlyMap<string, string | undefined>;
	now: number;
}) {
	return (
		<PageSection aria-labelledby="dash-landed">
			<SectionTitle id="dash-landed">
				Change saved, not yet checked
			</SectionTitle>
			{shownLanded.length === 0 ? (
				<Text tone="secondary">Nothing is waiting for a check.</Text>
			) : (
				<ul className="grid gap-1">
					{shownLanded.map(({ attempt, workItem }) => (
						<li key={attempt.id} className="grid gap-0.5">
							<div className="flex flex-wrap gap-2">
								<WorkLink id={workItem.id} title={workItem.title} />
								<Text role="caption" tone="secondary">
									saved {ageLabel(attempt.finishedAt ?? attempt.startedAt, now)}{" "}
									ago
								</Text>
							</div>
							{checkWait.get(workItem.id) && (
								<Text role="caption" tone="secondary">
									{workStatusDetail(checkWait.get(workItem.id)!)}
								</Text>
							)}
						</li>
					))}
				</ul>
			)}
		</PageSection>
	);
}

export function EstimateAndActual({
	finished,
	typical,
}: {
	finished: DashboardAttemptRow[];
	typical: ReadonlyMap<string, number>;
}) {
	return (
		<PageSection aria-labelledby="dash-estimate">
			<SectionTitle id="dash-estimate">Estimate and actual</SectionTitle>
			<Text tone="secondary" role="caption">
				The estimate is the median time of the last finished tries of the same
				kind of Work here.
			</Text>
			{finished.length === 0 ? (
				<Text tone="secondary">No finished tries to compare yet.</Text>
			) : (
				<Table scrollLabel="Estimate and actual table">
					<TableHeader>
						<TableRow>
							<TableHead>Work</TableHead>
							<TableHead className="text-right">Estimate (min)</TableHead>
							<TableHead className="text-right">Actual (min)</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{finished.slice(0, LIST_LIMIT).map(({ attempt, workItem }) => {
							const actual = minutesBetween(
								attempt.startedAt,
								Date.parse(attempt.finishedAt!),
							);
							const estimate = typical.get(workItem.workKind) ?? actual;
							return (
								<TableRow key={attempt.id}>
									<TableCell className="min-w-40 whitespace-normal">
										<WorkLink id={workItem.id} title={workItem.title} />
									</TableCell>
									<TableCell className="text-right tabular-nums">
										{estimate}
									</TableCell>
									<TableCell
										className={`text-right tabular-nums ${
											actual > estimate * 2 ? "text-kumo-warning" : ""
										}`}
									>
										{actual}
									</TableCell>
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			)}
		</PageSection>
	);
}
