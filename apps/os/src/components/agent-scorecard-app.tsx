import {
	formatPercent,
	formatCompact,
	formatUsd,
	formatTokens,
	useOsFormattingPreferences,
} from "@/lib/format";
import { useQuery } from "@tanstack/react-query";
import type { AgentScorecardConfig } from "@tedix/api-contract/schemas/os-session-apps";
import { osQuery } from "@/lib/os-query-options";
import { workRefreshOptions } from "@/lib/work-refresh";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { Collection } from "@/components/kumo/page";
import { PageShell } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";

const percent = (rate: number | null) =>
	rate === null ? "—" : formatPercent(rate);
const minutes = (ms: number | null) =>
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

function kindLabel(row: {
	size: string | null;
	risk: string | null;
	tags: string[];
}): string {
	const parts = [
		row.size ? `${row.size} tasks` : "Any size",
		row.risk ? `${row.risk} risk` : "Any risk",
	];
	if (row.tags.length) parts.push(row.tags.join(", "));
	return parts.join(" · ");
}

export function AgentScorecardApp({
	config,
}: {
	config: AgentScorecardConfig;
}) {
	useOsFormattingPreferences();
	const query = useQuery({
		...osQuery.workItems.getAgentScorecard.queryOptions({
			input: config.projectId ? { projectId: config.projectId } : {},
		}),
		...workRefreshOptions,
	});
	const weekly = query.data?.weekly;
	const missingModelCount =
		weekly?.rows.filter((row) => !row.model).length ?? 0;
	return (
		<PageShell
			title="Agent scorecard"
			description="Each agent's last 7 days, per kind of task: which changes were saved, which were checked, what they cost and what people had to fix."
			data-workspace-app-entry="agent-scorecard"
		>
			<ListState
				query={query}
				label="agent scores"
				isEmpty={!weekly?.rows.length}
				empty={
					<ListEmpty
						title="No agent work in the last 7 days"
						description="Scores appear here after agents start tasks."
					/>
				}
				rows={2}
				rowClassName="h-96 sm:h-72"
			>
				<div className="grid min-w-0 gap-3">
					<Collection aria-label="Weekly agent scorecard">
						{weekly?.rows.map((row) => (
							<li
								key={JSON.stringify([
									row.executor,
									row.model,
									row.size,
									row.risk,
									row.tags,
								])}
							>
								<div className="grid gap-1 px-4 py-3">
									<Text as="h2" role="section" className="wrap-anywhere">
										{names[row.executor] ?? row.executor}
									</Text>
									{row.model && (
										<Text tone="secondary" className="wrap-anywhere">
											{row.model}
										</Text>
									)}
									<Text tone="secondary" className="wrap-anywhere">
										{kindLabel(row)}
									</Text>
								</div>
								<MetricGrid columns={3} className="border-b-0">
									<MetricItem
										label="Items"
										value={`${row.items} (${row.attempts} runs)`}
									/>
									<MetricItem
										label="Change saved"
										value={`${percent(row.landedRate)} · ${row.landedItems}`}
									/>
									<MetricItem
										label="Checked"
										value={percent(row.verifiedRate)}
									/>
									<MetricItem
										label="First try"
										value={percent(row.firstAttemptLandedRate)}
									/>
									<MetricItem
										label="Time to save"
										value={minutes(row.medianTimeToLandMs)}
									/>
									<MetricItem
										label="Tokens / saved change"
										value={
											row.tokensPerLanded === null
												? "—"
												: formatTokens(row.tokensPerLanded)
										}
									/>
									<MetricItem
										label="Cost / saved change"
										value={formatUsd(row.costPerLandedUsd)}
									/>
									<MetricItem
										label="Human asks"
										value={row.humanInterventions}
									/>
									<MetricItem
										label="Fixed/reverted ≤7d"
										value={row.fixedOrRevertedWithin7d ?? "—"}
									/>
								</MetricGrid>
							</li>
						))}
					</Collection>
					{missingModelCount > 0 && (
						<Text as="p" tone="secondary">
							Model not reported for {missingModelCount}{" "}
							{missingModelCount === 1 ? "row" : "rows"}.
						</Text>
					)}
					<Text as="p" tone="secondary">
						Runs started in the last 7 days, grouped by agent, model and task
						kind (size, risk and tags). Change saved counts items whose run
						finished with commits. Checked means someone confirmed the result
						after the change was saved. First try is items whose first run saved
						the change. — means unknown. Human asks are Work interactions
						created on the item during the week. Fixed/reverted counts saved
						changes that were changed again or reverted within 7 days.
					</Text>
				</div>
			</ListState>
		</PageShell>
	);
}
