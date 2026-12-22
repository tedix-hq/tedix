import type { SkillRun } from "@tedix/api-contract/schemas/skill-run-schemas";
import {
	RUN_ERROR_HEADLINE_LENGTH,
	summarizeRunError,
} from "@tedix/api-contract/utils/run-error";
import { CostChip } from "@/components/cost-chip";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Empty } from "@/components/kumo/empty";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { PageSection } from "@/components/kumo/page";
import { DetailFact, DetailFacts } from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { findSkillDefinitionHealth } from "@/components/run-definition-health";
import {
	RunDetailSectionHeader,
	RunWorkItemLink,
	type QueryState,
} from "@/components/run-detail-supporting-records";
import { RunReconciliationPanel } from "@/components/run-trace";
import type { osApi } from "@/lib/api";
import { callCostRunReading, queryReading } from "@/lib/cost-reading";
import { formatCount } from "@/lib/format";
import { absoluteTime, formatDurationMs } from "@/lib/time";

export function RunSummary({
	run,
	assistantName,
}: {
	run: Pick<SkillRun, "startedAt" | "completedAt" | "workItemId">;
	assistantName: string;
}) {
	return (
		<DetailFacts>
			<DetailFact label="Assistant">{assistantName}</DetailFact>
			{run.startedAt && (
				<DetailFact label="Started">
					<time dateTime={run.startedAt}>{absoluteTime(run.startedAt)}</time>
				</DetailFact>
			)}
			{run.completedAt && (
				<DetailFact label="Finished">
					<time dateTime={run.completedAt}>
						{absoluteTime(run.completedAt)}
					</time>
				</DetailFact>
			)}
			{run.workItemId && (
				<DetailFact label="Work Item">
					<RunWorkItemLink workItemId={run.workItemId} />
				</DetailFact>
			)}
		</DetailFacts>
	);
}

export function RunErrorAlert({ error }: { error: string }) {
	// One line on the page; the full stored text stays in Details.
	const summary = summarizeRunError(error, RUN_ERROR_HEADLINE_LENGTH);
	return (
		<Alert variant="destructive">
			<AlertTitle>Run error</AlertTitle>
			<AlertDescription className="min-w-0 truncate">
				{summary}
			</AlertDescription>
			{error !== summary && (
				<Collapsible>
					<CollapsibleDefaultTrigger className="w-fit">
						Details
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<CodeBlock code={error} lang="text" />
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</Alert>
	);
}

type CallCostsQuery = QueryState<
	Awaited<ReturnType<typeof osApi.tediUsage.getCallCosts>>
>;

/** The ledger rows for one run and their cost reading. */
export function runCostReading(runId: string, costs: CallCostsQuery) {
	const rows = (costs.data?.costs ?? []).filter((row) => row.runId === runId);
	// Preserve the list's provenance classifier: unpriced and quarantined rows
	// must never turn into an apparent spend total. Empty attribution is not zero.
	const reading =
		queryReading(costs) ??
		callCostRunReading(rows, { emptyReason: "no_attribution_path" });
	return { rows, reading };
}

export function RunCostsSection({
	run,
	costs,
}: {
	run: Pick<SkillRun, "id" | "costSummary">;
	costs: CallCostsQuery;
}) {
	const { rows, reading } = runCostReading(run.id, costs);
	const tokens = rows.reduce((total, row) => total + row.totalTokens, 0);
	const summary = run.costSummary;
	return (
		<PageSection>
			<RunDetailSectionHeader
				title="Costs"
				description="Recorded usage and costs linked to this run."
			/>
			{costs.isPending ? (
				<Skeleton className="h-14" aria-label="Loading costs" />
			) : costs.isError ? (
				<LoadError
					title="Costs could not be loaded"
					error={costs.error}
					onRetry={costs.refetch}
					retrying={costs.isFetching}
				/>
			) : summary == null && rows.length === 0 ? (
				<Empty appearance="inline" title="No cost was recorded for this run" />
			) : (
				<MetricGrid
					aria-label="Run cost summary"
					appearance="bounded"
					columns={summary ? (rows.length > 0 ? 6 : 4) : 2}
				>
					{summary && (
						<>
							<MetricItem label="Steps" value={summary.steps} />
							<MetricItem label="Tool calls" value={summary.toolCalls} />
							<MetricItem label="Retries" value={summary.retries} />
							{formatDurationMs(summary.wallMs) && (
								<MetricItem
									label="Duration"
									value={formatDurationMs(summary.wallMs)}
								/>
							)}
						</>
					)}
					{rows.length > 0 && (
						<>
							<MetricItem
								label="Cost"
								value={
									<CostChip
										reading={reading}
										subject="Ledger cost attributed to this run"
									/>
								}
							/>
							<MetricItem label="Tokens" value={formatCount(tokens)} />
						</>
					)}
				</MetricGrid>
			)}
		</PageSection>
	);
}

export function RunTechnicalSection({
	run,
	definitionHealth,
}: {
	run: SkillRun;
	definitionHealth: QueryState<
		Awaited<ReturnType<typeof osApi.workflows.listDefinitionHealth>>
	>;
}) {
	return (
		<PageSection>
			<Collapsible>
				<CollapsibleDefaultTrigger className="w-fit">
					Technical details
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div className="grid gap-2 pt-2">
						<Text as="p" role="label" tone="secondary" className="m-0">
							Execution details, the last status check, and whether this run
							used the skill's current version.
						</Text>
						<RunReconciliationPanel
							run={run}
							definitionHealth={
								definitionHealth.data
									? findSkillDefinitionHealth(
											definitionHealth.data.health,
											run.skillId,
										)
									: undefined
							}
							definitionEvidenceTruncated={
								definitionHealth.data?.truncated ?? false
							}
						/>
						{definitionHealth.isError && (
							<LoadError
								title="The skill's version could not be checked."
								error={definitionHealth.error}
								onRetry={definitionHealth.refetch}
								retrying={definitionHealth.isFetching}
							/>
						)}
					</div>
				</CollapsibleDefaultContent>
			</Collapsible>
		</PageSection>
	);
}
