import { SectionTitle } from "@/components/kumo/page";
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
		<section aria-labelledby="dash-running" className="grid gap-2">
			<SectionTitle id="dash-running">Running now</SectionTitle>
			{runningRows.length === 0 ? (
				<Text tone="secondary">Nothing is running here.</Text>
			) : (
				<table className="w-full text-left type-tedix-body">
					<thead>
						<tr className="text-kumo-subtle">
							<th className="py-1 font-normal">Work</th>
							<th className="py-1 font-normal">Who</th>
							<th className="py-1 font-normal">Model</th>
							<th className="py-1 text-right font-normal">Usage so far</th>
							<th className="py-1 text-right font-normal">Minutes</th>
							<th className="py-1 text-right font-normal">Typical</th>
						</tr>
					</thead>
					<tbody>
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
									<tr key={attempt.id} className="border-t border-kumo-line">
										<td className="py-1 pr-2">
											<WorkLink id={workItem.id} title={workItem.title} />
										</td>
										<td className="py-1 pr-2">
											{actor.harness ??
												workPrincipalTooltip(
													attempt.executorType,
													attempt.executorId,
													names,
												)}
										</td>
										<td className="py-1 pr-2">
											{attemptModel(attempt.metadata) ?? "—"}
										</td>
										<td className="py-1 pr-2 text-right">
											{attemptUsageSoFar(attempt.metadata) ?? ""}
										</td>
										<td
											className={`py-1 text-right ${
												usual !== undefined && minutes > usual * 2
													? "text-kumo-warning"
													: ""
											}`}
										>
											{minutes}
										</td>
										<td className="py-1 text-right text-kumo-subtle">
											{usual === undefined ? "—" : usual}
										</td>
									</tr>
								);
							})}
					</tbody>
				</table>
			)}
		</section>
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
		<section aria-labelledby="dash-landed" className="grid gap-2">
			<SectionTitle id="dash-landed">Landed, not yet checked</SectionTitle>
			{shownLanded.length === 0 ? (
				<Text tone="secondary">Nothing is waiting for a check.</Text>
			) : (
				<ul className="grid gap-1">
					{shownLanded.map(({ attempt, workItem }) => (
						<li key={attempt.id} className="grid gap-0.5">
							<div className="flex flex-wrap gap-2">
								<WorkLink id={workItem.id} title={workItem.title} />
								<Text role="caption" tone="secondary">
									landed{" "}
									{ageLabel(attempt.finishedAt ?? attempt.startedAt, now)} ago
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
		</section>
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
		<section aria-labelledby="dash-estimate" className="grid gap-2">
			<SectionTitle id="dash-estimate">Estimate and actual</SectionTitle>
			<Text tone="secondary" role="caption">
				The estimate is the median time of the last finished tries of the same
				kind of Work here.
			</Text>
			{finished.length === 0 ? (
				<Text tone="secondary">No finished tries to compare yet.</Text>
			) : (
				<table className="w-full text-left type-tedix-body">
					<thead>
						<tr className="text-kumo-subtle">
							<th className="py-1 font-normal">Work</th>
							<th className="py-1 text-right font-normal">Estimate (min)</th>
							<th className="py-1 text-right font-normal">Actual (min)</th>
						</tr>
					</thead>
					<tbody>
						{finished.slice(0, LIST_LIMIT).map(({ attempt, workItem }) => {
							const actual = minutesBetween(
								attempt.startedAt,
								Date.parse(attempt.finishedAt!),
							);
							const estimate = typical.get(workItem.workKind) ?? actual;
							return (
								<tr key={attempt.id} className="border-t border-kumo-line">
									<td className="py-1 pr-2">
										<WorkLink id={workItem.id} title={workItem.title} />
									</td>
									<td className="py-1 text-right">{estimate}</td>
									<td
										className={`py-1 text-right ${
											actual > estimate * 2 ? "text-kumo-warning" : ""
										}`}
									>
										{actual}
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}
		</section>
	);
}
