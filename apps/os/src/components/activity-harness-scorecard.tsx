import {
	formatPercent,
	formatCompact,
	useOsFormattingPreferences,
} from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { workRefreshOptions } from "@/lib/work-refresh";
import { WorkListSkeleton, WorkReadFailure } from "./work-surface-primitives";
import {
	Table,
	TableBody,
	TableCaption,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "./kumo/table";
import { Text } from "./kumo/text";

const value = (n: number | null) => (n === null ? "—" : formatCompact(n));
const time = (ms: number | null) =>
	ms === null ? "—" : `${formatCompact(ms / 60_000)}m`;
const names: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	cursor: "Cursor",
	antigravity: "Antigravity",
	opencode: "OpenCode",
	devin: "Devin",
	tedi: "Tedi",
};

export function ActivityHarnessScorecard({
	scopes,
}: {
	scopes: (string | undefined)[];
}) {
	useOsFormattingPreferences();
	const [days, setDays] = useState<7 | 30>(7);
	const headingId = useId();
	const query = useQuery({
		...osQuery.workItems.getAgentScorecard.queryOptions({
			input: scopes.includes(undefined)
				? {}
				: {
						projectIds: [
							...new Set(
								scopes.filter((scope): scope is string => scope !== undefined),
							),
						],
					},
		}),
		...workRefreshOptions,
	});
	const history = query.data?.history;
	if (query.isPending) {
		return <WorkListSkeleton label="Loading agent scorecard" />;
	}
	if (!history) {
		return (
			<WorkReadFailure
				title="Agent scorecard unavailable"
				error={query.error ?? new Error("Scorecard history unavailable")}
				onRetry={() => query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	const window = history.windows.find((window) => window.days === days);
	const missingModelCount =
		window?.rows.filter((row) => !row.model).length ?? 0;
	return (
		<section aria-labelledby={headingId} className="grid min-w-0 gap-2">
			<Text as="h3" role="section" weight="medium" id={headingId}>
				Agent scorecard · Last {days} days
			</Text>
			<SegmentedControl
				ariaLabel="Scorecard period"
				value={String(days) as "7" | "30"}
				onValueChange={(next) => setDays(next === "7" ? 7 : 30)}
				options={[
					{ value: "7", label: "7 days" },
					{ value: "30", label: "30 days" },
				]}
			/>
			{window?.rows.length ? (
				<Table
					aria-describedby={headingId}
					scrollLabel={`Agent scorecard for the last ${days} days`}
					mobileLayout="stacked"
					className="w-full table-fixed max-sm:flex max-sm:flex-col [&_td]:whitespace-normal [&_td]:break-words [&_th]:whitespace-normal"
				>
					{missingModelCount > 0 && (
						<TableCaption className="text-left max-sm:order-last">
							Model not reported for {missingModelCount}{" "}
							{missingModelCount === 1 ? "row" : "rows"}.
						</TableCaption>
					)}
					<TableHeader>
						<TableRow>
							{[
								"Agent / model",
								"Outcomes",
								"Settlement",
								"Cost / quality",
							].map((label) => (
								<TableHead key={label} scope="col">
									{label}
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{window.rows.map((row) => (
							<TableRow key={JSON.stringify([row.executor, row.model])}>
								<TableCell label="Agent / model">
									<div>
										{names[row.executor] ?? row.executor}
										{row.model && (
											<>
												<br />
												<Text tone="secondary">{row.model}</Text>
											</>
										)}
									</div>
								</TableCell>
								<TableCell label="Outcomes">
									<div>
										<div>
											{row.attempts} runs · {row.items} items
										</div>
										<div>
											Succeeded {row.succeeded} · Unverified{" "}
											{row.landedUnverified}
										</div>
										<div>
											Failed {row.failed} · Cancelled {row.cancelled}
										</div>
										<div>
											Expired {row.expired} · Rejected {row.rejected} ·
											Unsettled {row.unsettled}
										</div>
										<div>
											Success{" "}
											{row.successRate === null
												? "—"
												: formatPercent(row.successRate)}
										</div>
									</div>
								</TableCell>
								<TableCell label="Settlement">
									<div>
										<div>Median {time(row.medianSettleMs)}</div>
										<div>p90 {time(row.p90SettleMs)}</div>
										<div>{value(row.attemptsPerItem)} runs/item</div>
										<div>{row.landedItems} items with a saved change</div>
									</div>
								</TableCell>
								<TableCell label="Cost / quality">
									<div>
										<div>
											USD/saved change {value(row.costPerLandedItemUsd)}
										</div>
										<div>
											Tokens/saved change {value(row.tokensPerLandedItem)}
										</div>
										<div>
											Reverts {value(row.reverts)} · Red CI {value(row.redCi)}
										</div>
										<div>
											CI observed {row.qualityObservedCommits}/
											{row.landedCommits} commits
										</div>
									</div>
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			) : (
				<Text tone="secondary">
					No agent started work in the last {days} days.
				</Text>
			)}
			<Text tone="secondary">
				Runs started in this period, grouped by tool and model. Success is
				succeeded divided by all finished runs; unverified results stay
				separate. Median and p90 measure time per finished run. Cost and tokens
				include all runs, divided by items with a newly saved change. — means
				unknown. Reverts and red CI count exact commits linked by Work trailers;
				CI coverage is shown and quality can change after the change is saved.
			</Text>
			<Text tone="secondary">
				Observed {formatDateTime(new Date(history.observedAt))}
			</Text>
		</section>
	);
}
