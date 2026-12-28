import type { GetRoutingModeResult } from "@tedix/api-contract/schemas/routing-mode";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import {
	formatNumber,
	formatPercent,
	formatUsd,
	sentenceCase,
} from "@/lib/format";
import { formatDurationMs } from "@/lib/time";

const AGENTS: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	cursor: "Cursor",
	opencode: "OpenCode",
	devin: "Devin",
	t3: "T3",
	tedi: "Tedi",
};
const COST_TRENDS: Record<string, string> = {
	lower: "cheaper than the 30-day average",
	higher: "dearer than the 30-day average",
	steady: "steady",
	unknown: "not enough data",
};
const SUCCESS_TRENDS: Record<string, string> = {
	higher: "above the 30-day average",
	lower: "below the 30-day average",
	steady: "steady",
	unknown: "not enough data",
};

export function OutcomesSection({
	outcomes,
}: {
	outcomes: GetRoutingModeResult["outcomes"];
}) {
	const week = outcomes.windows.find((window) => window.days === 7);
	const month = outcomes.windows.find((window) => window.days === 30);
	return (
		<SettingsSection aria-label="Cost per success">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Cost per success</SectionTitle>
					<SectionDescription>
						From recorded Work runs. Cost counts only runs that reported usage;
						a saved change is not proof its result is correct.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-3">
				<MetricGrid columns={4} appearance="bounded">
					<MetricItem
						label="Cost per success, 7 days"
						value={formatUsd(week?.costPerSuccessUsd ?? null)}
						description={`Trend: ${COST_TRENDS[outcomes.trend.costPerSuccess]}`}
					/>
					<MetricItem
						label="Cost per success, 30 days"
						value={formatUsd(month?.costPerSuccessUsd ?? null)}
					/>
					<MetricItem
						label="Success rate, 7 days"
						value={formatPercent(week?.successRate ?? null)}
						description={`Trend: ${SUCCESS_TRENDS[outcomes.trend.successRate]}`}
					/>
					<MetricItem
						label="Success rate, 30 days"
						value={formatPercent(month?.successRate ?? null)}
						description={`${month?.succeeded ?? 0} of ${month?.attempts ?? 0} runs`}
					/>
				</MetricGrid>
				{outcomes.agents.length > 0 && (
					<Table appearance="bounded" className="tabular-nums">
						<TableHeader>
							<TableRow>
								<TableHead>Agent and model, 30 days</TableHead>
								<TableHead className="text-right">Runs</TableHead>
								<TableHead className="text-right">Success</TableHead>
								<TableHead className="text-right">Cost per success</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{outcomes.agents.map((agent) => (
								<TableRow key={`${agent.executor}:${agent.model ?? ""}`}>
									<TableCell>
										{AGENTS[agent.executor] ?? agent.executor}
										{agent.model ? ` · ${agent.model}` : ""}
									</TableCell>
									<TableCell className="text-right">{agent.attempts}</TableCell>
									<TableCell className="text-right">
										{formatPercent(agent.successRate)}
									</TableCell>
									<TableCell className="text-right">
										{formatUsd(agent.costPerSuccessUsd)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

const weekCompare = (
	current: string,
	previous: string,
	previousAttempts: number,
) => (previousAttempts ? `${current} (was ${previous})` : current);

export function KindOutcomesSection({
	rows,
}: {
	rows: GetRoutingModeResult["outcomes"]["byKind"];
}) {
	return (
		<SettingsSection aria-label="Results by kind of Work">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Results by kind of Work</SectionTitle>
					<SectionDescription>
						The last 7 days for each kind of Work and agent, model and effort,
						with the 7 days before in brackets. Verified success counts runs
						that succeeded and were not redone later. Rounds is the average try
						number of a success. Asked a person is the share of tasks that
						stopped to wait on someone. A small number of runs are not proof of
						strength or weakness.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				{rows.length === 0 ? (
					<Text as="p" tone="secondary">
						No Work runs finished in the last two weeks.
					</Text>
				) : (
					<Table appearance="bounded" className="tabular-nums">
						<TableHeader>
							<TableRow>
								<TableHead>Kind</TableHead>
								<TableHead>Agent, model and effort</TableHead>
								<TableHead className="text-right">Runs</TableHead>
								<TableHead className="text-right">Verified success</TableHead>
								<TableHead className="text-right">Cost per success</TableHead>
								<TableHead className="text-right">Rounds</TableHead>
								<TableHead className="text-right">Time per success</TableHead>
								<TableHead className="text-right">Asked a person</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{rows.map((row) => {
								const now = row.thisWeek;
								const before = row.previousWeek;
								return (
									<TableRow
										key={`${row.workKind}:${row.tool}:${row.model}:${row.effort}`}
									>
										<TableCell>{sentenceCase(row.workKind)}</TableCell>
										<TableCell>
											{row.tool
												? (AGENTS[row.tool] ?? row.tool)
												: "No agent recorded"}
											{row.model ? ` · ${row.model}` : ""}
											{row.effort ? ` · ${row.effort}` : ""}
										</TableCell>
										<TableCell className="text-right">
											{weekCompare(
												String(now.attempts),
												String(before.attempts),
												before.attempts,
											)}
										</TableCell>
										<TableCell className="text-right">
											{weekCompare(
												formatPercent(now.verifiedRate),
												formatPercent(before.verifiedRate),
												before.attempts,
											)}
										</TableCell>
										<TableCell className="text-right">
											{weekCompare(
												formatUsd(now.costPerSuccessUsd),
												formatUsd(before.costPerSuccessUsd),
												before.attempts,
											)}
										</TableCell>
										<TableCell className="text-right">
											{now.roundsPerSuccess === null
												? "No successful runs"
												: formatNumber(now.roundsPerSuccess, {
														minimumFractionDigits: 1,
														maximumFractionDigits: 1,
													})}
										</TableCell>
										<TableCell className="text-right">
											{formatDurationMs(now.timePerSuccessMs)}
										</TableCell>
										<TableCell className="text-right">
											{formatPercent(now.personAskRate)}
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
