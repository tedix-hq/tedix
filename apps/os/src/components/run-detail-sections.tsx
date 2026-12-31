import type { SkillRun } from "@tedix/api-contract/schemas/skill-run-schemas";
import { isRecord } from "@tedix/api-contract/utils/is-record";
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
import { Link } from "@/components/kumo/link";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { PageSection, SectionTitle } from "@/components/kumo/page";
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
import { SkillRunGiven } from "@/components/skill-run-given";
import type { osApi } from "@/lib/api";
import { callCostRunReading, queryReading } from "@/lib/cost-reading";
import { formatCount } from "@/lib/format";
import { absoluteTime, formatDurationMs } from "@/lib/time";

export function RunSummary({
	run,
	assistantName,
}: {
	run: Pick<SkillRun, "status" | "startedAt" | "completedAt" | "workItemId">;
	assistantName: string;
}) {
	return (
		<DetailFacts>
			<DetailFact label="Assistant">{assistantName}</DetailFact>
			{run.startedAt && (
				<DetailFact
					label={run.status === "skipped" ? "Scheduled for" : "Started"}
				>
					<time dateTime={run.startedAt}>{absoluteTime(run.startedAt)}</time>
				</DetailFact>
			)}
			{run.completedAt && run.status !== "skipped" && (
				<DetailFact label="Finished">
					<time dateTime={run.completedAt}>
						{absoluteTime(run.completedAt)}
					</time>
				</DetailFact>
			)}
			{run.workItemId && (
				<DetailFact label="Task">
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

/** The result's own words, from the same fields the run lists read. */
function resultSummary(result: unknown): string | null {
	if (typeof result === "string") return result.trim() || null;
	if (!isRecord(result)) return null;
	const background = isRecord(result.backgroundOutcome)
		? result.backgroundOutcome.summary
		: null;
	for (const text of [result.summary, result.message, background])
		if (typeof text === "string" && text.trim()) return text.trim();
	return null;
}

/** What the run was given, so two runs of one skill can be compared. */
export function RunGivenSection({ params }: { params: SkillRun["params"] }) {
	return (
		<PageSection>
			<SectionTitle>What it was given</SectionTitle>
			<SkillRunGiven params={params} />
		</PageSection>
	);
}

/** What a finished run produced, first on its page. */
export function RunResultSection({ result }: { result: unknown }) {
	const summary = resultSummary(result);
	const reportOutputId =
		isRecord(result) && typeof result.reportOutputId === "string"
			? result.reportOutputId
			: null;
	return (
		<PageSection>
			<SectionTitle>Result</SectionTitle>
			{reportOutputId ? (
				<Link href={`/outputs/${encodeURIComponent(reportOutputId)}`}>
					Open saved report
				</Link>
			) : null}
			{summary || !reportOutputId ? (
				<Text
					as="p"
					tone={summary ? undefined : "secondary"}
					className="m-0 max-w-prose whitespace-pre-line wrap-anywhere"
				>
					{summary ?? "The run finished without writing a summary."}
				</Text>
			) : null}
			{isRecord(result) || Array.isArray(result) ? (
				<Collapsible>
					<CollapsibleDefaultTrigger className="w-fit">
						Everything it returned
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<CodeBlock code={JSON.stringify(result, null, 2)} lang="json" />
					</CollapsibleDefaultContent>
				</Collapsible>
			) : null}
		</PageSection>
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
