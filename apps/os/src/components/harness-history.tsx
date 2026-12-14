import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	HarnessEvalResult,
	HarnessEvalRun,
	HarnessPromotionStatus,
	HarnessVersion,
	TraceBundleOutcome,
} from "@tedix/api-contract/schemas/harness-version";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	formatCount,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { osApi } from "@/lib/api";
import { isAuthorizationError } from "@/lib/orpc-error";
import {
	harnessCompareQueryOptions,
	harnessEvalResultsQueryOptions,
	harnessEvalRunsQueryOptions,
	harnessEvalSummaryQueryOptions,
	harnessTraceBundlesQueryOptions,
	harnessVersionsQueryOptions,
} from "@/lib/query-options/harness";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/*
 * History of a tedi's harness (its instructions, model and tool setup).
 * Access: the reads need the `mcp:tedis.read` scope and a tedi owned by the
 * caller's organization, so any member can read them. Advancing a version one
 * step is a write (`tedis:update`, admin-tier), so only owners and admins see
 * the Advance action. It never makes a version the live active one.
 */

/** Roles the API lets advance a version (`tedis:update` is admin-tier). */
export function canAdvanceHarnessVersions(role: string | null | undefined) {
	return role === "owner" || role === "admin";
}

/** Statuses the promotion ladder can move forward from. */
const ADVANCEABLE: ReadonlySet<HarnessPromotionStatus> = new Set([
	"proposed",
	"evaluated",
	"canary",
]);

/** Plain-language result of one advance call. */
function describeAdvance(
	decision: {
		applied: boolean;
		nextStatus: HarnessPromotionStatus;
		reasons: string[];
	} | null,
): { ok: boolean; message: string } {
	if (decision === null) {
		return { ok: false, message: "This version no longer exists." };
	}
	if (decision.applied) {
		return {
			ok: true,
			message: `Moved to ${PROMOTION_STATUS[decision.nextStatus].label}.`,
		};
	}
	const reasons = decision.reasons.join(" ");
	return {
		ok: false,
		message: reasons
			? `Not advanced: ${reasons}`
			: "Not advanced: the promotion gate did not allow it.",
	};
}

function AdvanceVersion({ version }: { version: HarnessVersion }) {
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const advance = useMutation({
		mutationFn: () =>
			osApi.harness.promoteHarnessVersion({ harnessVersionId: version.id }),
		onSettled: async () => {
			setConfirming(false);
			await queryClient.invalidateQueries({
				queryKey: osQuery.harness.key({ type: "query" }),
			});
		},
	});
	const result = advance.data ? describeAdvance(advance.data.decision) : null;
	return (
		<div data-slot="harness-advance" className="grid min-w-0 gap-1">
			{confirming ? (
				<div
					className="flex flex-wrap items-center gap-2"
					role="group"
					aria-label="Confirm advance"
				>
					<Text as="span" role="label" tone="secondary">
						Advance version {version.version} one step? It will not become the
						active version.
					</Text>
					<Button
						size="sm"
						loading={advance.isPending}
						onClick={() => advance.mutate()}
					>
						Advance
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={advance.isPending}
						onClick={() => setConfirming(false)}
					>
						Cancel
					</Button>
				</div>
			) : (
				<Button
					size="sm"
					variant="link"
					className="w-fit"
					onClick={() => {
						advance.reset();
						setConfirming(true);
					}}
				>
					Advance one step
				</Button>
			)}
			{result && (
				<Text
					as="span"
					role="label"
					tone={result.ok ? "secondary" : "error"}
					data-slot="harness-advance-result"
				>
					{result.message}
				</Text>
			)}
			{advance.isError && (
				<Text as="span" role="label" tone="error">
					{isAuthorizationError(advance.error)
						? "Your access does not allow advancing versions."
						: "The version could not be advanced. Try again."}
				</Text>
			)}
		</div>
	);
}

export const PROMOTION_STATUS: Record<
	HarnessPromotionStatus,
	{ label: string; variant: BadgeVariant }
> = {
	proposed: { label: "Proposed", variant: "outline" },
	evaluated: { label: "Evaluated", variant: "info" },
	canary: { label: "Canary", variant: "warning" },
	active: { label: "Active", variant: "success" },
	promoted: { label: "Promoted", variant: "success" },
	rejected: { label: "Rejected", variant: "secondary" },
	rolled_back: { label: "Rolled back", variant: "secondary" },
};

export type VersionFilter = "all" | HarnessPromotionStatus;
export type RunFilter = "all" | "passed" | "failed";

/** Newest first, regardless of the order the API returned. */
function newestFirst<T extends { createdAt: string }>(rows: readonly T[]): T[] {
	return [...rows].sort(
		(a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
	);
}

function filterVersions(
	versions: readonly HarnessVersion[],
	filter: VersionFilter,
): HarnessVersion[] {
	return newestFirst(versions).filter(
		(version) => filter === "all" || version.promotionStatus === filter,
	);
}

function filterRuns(
	runs: readonly HarnessEvalRun[],
	filter: RunFilter,
): HarnessEvalRun[] {
	return newestFirst(runs).filter(
		(run) =>
			filter === "all" || (filter === "passed" ? run.eligible : !run.eligible),
	);
}

const VERSION_FILTERS: { value: VersionFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "active", label: "Active" },
	{ value: "promoted", label: "Promoted" },
	{ value: "canary", label: "Canary" },
	{ value: "proposed", label: "Proposed" },
	{ value: "rejected", label: "Rejected" },
];

const RUN_FILTERS: { value: RunFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "passed", label: "Passed" },
	{ value: "failed", label: "Failed" },
];

function Created({ at }: { at: string }) {
	return (
		<time dateTime={at} title={absoluteTime(at)}>
			{relativeTime(at)}
		</time>
	);
}

const DIFF_STATUS = {
	added: "Added",
	removed: "Removed",
	changed: "Changed",
} as const;

export function shortValue(value: string | null): string {
	if (value === null) return "none";
	return value.length > 16 ? `${value.slice(0, 16)}…` : value;
}

const BUNDLE_OUTCOME: Record<
	TraceBundleOutcome,
	{ label: string; variant: BadgeVariant }
> = {
	success: { label: "Succeeded", variant: "success" },
	partial: { label: "Partial", variant: "warning" },
	failure: { label: "Failed", variant: "warning" },
	escalated: { label: "Escalated", variant: "info" },
	aborted: { label: "Aborted", variant: "secondary" },
	unknown: { label: "Unknown", variant: "outline" },
};

/** Recent runs (trace bundles) recorded under one harness version. */
export function HarnessTraceBundles({
	tediId,
	versionId,
}: {
	tediId: string;
	versionId: string;
}) {
	const bundles = useQuery({
		...harnessTraceBundlesQueryOptions(tediId, versionId),
		staleTime: 60_000,
	});
	return (
		<div data-slot="harness-trace-bundles" className="grid min-w-0 gap-1">
			<Text as="span" role="label" tone="secondary">
				Recent runs
			</Text>
			{bundles.isPending && <ListSkeleton rows={1} />}
			{bundles.isError && (
				<LoadError
					title={
						isAuthorizationError(bundles.error)
							? "Runs are not readable with your access"
							: "Runs could not be loaded"
					}
					error={bundles.error}
					onRetry={() => {
						void bundles.refetch();
					}}
					retrying={bundles.isFetching}
				/>
			)}
			{bundles.isSuccess &&
				(bundles.data.bundles.length === 0 ? (
					<Text as="span" role="label" tone="secondary">
						No runs have been recorded under this version yet.
					</Text>
				) : (
					<ul className="m-0 grid list-none gap-0.5 p-0">
						{newestFirst(bundles.data.bundles).map((bundle) => {
							const outcome = BUNDLE_OUTCOME[bundle.outcome ?? "unknown"];
							return (
								<li
									key={bundle.id}
									data-trace-bundle={bundle.id}
									className="flex min-w-0 flex-wrap items-center gap-1.5"
								>
									<Badge variant={outcome.variant}>{outcome.label}</Badge>
									<span
										className="min-w-0 break-all type-tedix-body"
										title={bundle.runId}
									>
										Run {shortValue(bundle.runId)}
									</span>
									<Text as="span" role="label" tone="secondary">
										<Created at={bundle.createdAt} />
									</Text>
								</li>
							);
						})}
					</ul>
				))}
		</div>
	);
}

/** What differs from the active version, plus the promotion gate. Loaded on demand. */
export function HarnessVersionDetails({
	tediId,
	versionId,
}: {
	tediId: string;
	versionId: string;
}) {
	const compare = useQuery({
		...harnessCompareQueryOptions(tediId, versionId),
		staleTime: 60_000,
	});
	const evalSummary = useQuery({
		...harnessEvalSummaryQueryOptions(tediId, versionId),
		staleTime: 60_000,
	});
	return (
		<div data-slot="harness-version-details" className="grid min-w-0 gap-2">
			<HarnessTraceBundles tediId={tediId} versionId={versionId} />
			<div data-slot="harness-compare" className="grid min-w-0 gap-1">
				<Text as="span" role="label" tone="secondary">
					Compared with the active version
				</Text>
				{compare.isPending && <ListSkeleton rows={1} />}
				{compare.isError && (
					<LoadError
						title={
							isAuthorizationError(compare.error)
								? "The comparison is not readable with your access"
								: "The comparison could not be loaded"
						}
						error={compare.error}
						onRetry={() => {
							void compare.refetch();
						}}
						retrying={compare.isFetching}
					/>
				)}
				{compare.isSuccess &&
					(compare.data.base === null ? (
						<Text as="span" role="label" tone="secondary">
							This tedi has no active version to compare with.
						</Text>
					) : compare.data.componentDiffs.length === 0 ? (
						<Text as="span" role="label" tone="secondary">
							No component differs from version {compare.data.base.version}.
						</Text>
					) : (
						<ul className="m-0 grid list-none gap-0.5 p-0">
							{compare.data.componentDiffs.map((diff) => (
								<li
									key={diff.component}
									data-component-diff={diff.component}
									data-status={diff.status}
									className="flex min-w-0 flex-wrap items-center gap-1.5"
								>
									<Badge variant="outline">{DIFF_STATUS[diff.status]}</Badge>
									<Text as="span" role="label" tone="strong">
										{diff.component}
									</Text>
									<span
										className="min-w-0 break-all type-tedix-body"
										title={`${diff.base ?? "none"} → ${diff.candidate ?? "none"}`}
									>
										{shortValue(diff.base)} → {shortValue(diff.candidate)}
									</span>
								</li>
							))}
						</ul>
					))}
			</div>
			<div data-slot="harness-gate" className="grid min-w-0 gap-1">
				<Text as="span" role="label" tone="secondary">
					Promotion gate
				</Text>
				{evalSummary.isPending && <ListSkeleton rows={1} />}
				{evalSummary.isError && (
					<LoadError
						title={
							isAuthorizationError(evalSummary.error)
								? "The promotion gate is not readable with your access"
								: "The promotion gate could not be loaded"
						}
						error={evalSummary.error}
						onRetry={() => {
							void evalSummary.refetch();
						}}
						retrying={evalSummary.isFetching}
					/>
				)}
				{evalSummary.isSuccess && (
					<div className="grid min-w-0 gap-0.5">
						<span className="flex min-w-0 flex-wrap items-center gap-1.5">
							<Badge
								variant={evalSummary.data.gate.eligible ? "success" : "warning"}
							>
								{evalSummary.data.gate.eligible ? "Eligible" : "Not eligible"}
							</Badge>
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="tabular-nums"
							>
								{formatCount(evalSummary.data.summary.passedCount)} passed ·{" "}
								{formatCount(evalSummary.data.summary.failedCount)} failed
								{evalSummary.data.summary.latestScore === null
									? ""
									: ` · latest score ${formatPercent(evalSummary.data.summary.latestScore)}`}
							</Text>
						</span>
						{evalSummary.data.gate.reasons.map((reason) => (
							<Text key={reason} as="span" role="label" tone="secondary">
								{reason}
							</Text>
						))}
					</div>
				)}
			</div>
		</div>
	);
}

export function HarnessVersionRow({
	version,
	tediId,
}: {
	version: HarnessVersion;
	tediId?: string;
}) {
	useOsFormattingPreferences();
	const [open, setOpen] = useState(false);
	const role = useOsOperationalContext().data?.authority?.role;
	const status = PROMOTION_STATUS[version.promotionStatus];
	return (
		<li
			data-harness-version={version.id}
			data-status={version.promotionStatus}
			className="grid min-w-0 gap-1 rounded-lg px-3 py-2"
		>
			<span className="flex min-w-0 flex-wrap items-center gap-1.5">
				<Badge variant={status.variant}>{status.label}</Badge>
				<Text as="strong" role="body" tone="strong" weight="medium">
					Version {version.version}
				</Text>
			</span>
			<Text as="span" role="label" tone="secondary">
				{formatCount(Object.keys(version.components).length)} components ·{" "}
				<Created at={version.createdAt} />
				{version.reason ? ` · ${version.reason}` : ""}
			</Text>
			{tediId &&
				canAdvanceHarnessVersions(role) &&
				ADVANCEABLE.has(version.promotionStatus) && (
					<AdvanceVersion version={version} />
				)}
			{tediId && (
				<>
					<button
						type="button"
						aria-expanded={open}
						onClick={() => setOpen((value) => !value)}
						className="w-fit cursor-pointer border-0 bg-transparent p-0 text-left type-tedix-control underline"
					>
						{open ? "Hide details" : "Details and recent runs"}
					</button>
					{open && (
						<HarnessVersionDetails tediId={tediId} versionId={version.id} />
					)}
				</>
			)}
		</li>
	);
}

/** Results of one run: same version, lane and task set, newest first. */
export function resultsForRun(
	results: readonly HarnessEvalResult[],
	run: HarnessEvalRun,
): HarnessEvalResult[] {
	return newestFirst(results).filter(
		(result) =>
			(result.lane ?? null) === run.lane && result.taskSetId === run.taskSetId,
	);
}

/** Case-by-case results of one eval run (case, pass/fail, score). */
export function EvalRunResults({
	tediId,
	run,
}: {
	tediId: string;
	run: HarnessEvalRun;
}) {
	const results = useQuery({
		...harnessEvalResultsQueryOptions(tediId, run.harnessVersionId),
		staleTime: 60_000,
	});
	return (
		<div data-slot="harness-eval-results" className="grid min-w-0 gap-1">
			{results.isPending && <ListSkeleton rows={1} />}
			{results.isError && (
				<LoadError
					title={
						isAuthorizationError(results.error)
							? "Results are not readable with your access"
							: "Results could not be loaded"
					}
					error={results.error}
					onRetry={() => {
						void results.refetch();
					}}
					retrying={results.isFetching}
				/>
			)}
			{results.isSuccess &&
				(() => {
					const rows = resultsForRun(results.data.results, run);
					return rows.length === 0 ? (
						<Text as="span" role="label" tone="secondary">
							No case results were recorded for this run.
						</Text>
					) : (
						<ul className="m-0 grid list-none gap-0.5 p-0">
							{rows.map((result) => (
								<li
									key={result.id}
									data-eval-result={result.id}
									data-status={result.passed ? "passed" : "failed"}
									className="flex min-w-0 flex-wrap items-center gap-1.5"
								>
									<Badge variant={result.passed ? "success" : "warning"}>
										{result.passed ? "Pass" : "Fail"}
									</Badge>
									<span
										className="min-w-0 break-all type-tedix-body"
										title={result.id}
									>
										{shortValue(result.id)}
									</span>
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="tabular-nums"
									>
										score {formatPercent(result.score)} ·{" "}
										<Created at={result.createdAt} />
									</Text>
								</li>
							))}
						</ul>
					);
				})()}
		</div>
	);
}

export function EvalRunRow({
	run,
	tediId,
}: {
	run: HarnessEvalRun;
	tediId?: string;
}) {
	useOsFormattingPreferences();
	const [open, setOpen] = useState(false);
	return (
		<li
			data-eval-run={run.id}
			data-status={run.eligible ? "passed" : "failed"}
			className="grid min-w-0 gap-1 rounded-lg px-3 py-2"
		>
			<span className="flex min-w-0 flex-wrap items-center gap-1.5">
				<Badge variant={run.eligible ? "success" : "warning"}>
					{run.eligible ? "Passed" : "Failed"}
				</Badge>
				<Text as="strong" role="body" tone="strong" weight="medium">
					{run.lane}
				</Text>
			</span>
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				{formatCount(run.passed)} of {formatCount(run.total)} tasks passed ·
				mean score {formatPercent(run.meanScore)} ·{" "}
				<Created at={run.createdAt} />
			</Text>
			{tediId && (
				<>
					<button
						type="button"
						aria-expanded={open}
						onClick={() => setOpen((value) => !value)}
						className="w-fit cursor-pointer border-0 bg-transparent p-0 text-left type-tedix-control underline"
					>
						{open ? "Hide results" : "Show results"}
					</button>
					{open && <EvalRunResults tediId={tediId} run={run} />}
				</>
			)}
		</li>
	);
}

function HistoryEmpty({
	title,
	description,
}: {
	title: string;
	description: string;
}) {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<ClockCounterClockwise size={20} />
				</EmptyMedia>
				<EmptyTitle>{title}</EmptyTitle>
				<EmptyDescription>{description}</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

/** Harness versions and eval runs for one tedi, newest first. */
export function HarnessHistory({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const [versionFilter, setVersionFilter] = useState<VersionFilter>("all");
	const [runFilter, setRunFilter] = useState<RunFilter>("all");
	const versions = useQuery({
		...harnessVersionsQueryOptions(tediId),
		staleTime: 60_000,
	});
	const runs = useQuery({
		...harnessEvalRunsQueryOptions(tediId),
		staleTime: 60_000,
	});
	const versionRows = versions.data
		? filterVersions(versions.data.versions, versionFilter)
		: [];
	const runRows = runs.data ? filterRuns(runs.data.runs, runFilter) : [];

	return (
		<PageSection id="harness-history" className="scroll-mt-6">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Harness</SectionTitle>
					<SectionDescription>
						Each time this tedi's setup changes it gets a new version, and
						evaluations score it. Newest first. Owners and admins can advance a
						version one step.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>

			<div data-slot="harness-versions" className="grid min-w-0 gap-1.5">
				<Text as="span" role="label" tone="secondary">
					Versions
				</Text>
				<SegmentedControl
					ariaLabel="Filter versions by status"
					value={versionFilter}
					onValueChange={setVersionFilter}
					options={VERSION_FILTERS}
					compact
				/>
				{versions.isPending && <ListSkeleton rows={2} />}
				{versions.isError && (
					<LoadError
						title={
							isAuthorizationError(versions.error)
								? "Harness versions are not readable with your access"
								: "Harness versions could not be loaded"
						}
						error={versions.error}
						onRetry={() => {
							void versions.refetch();
						}}
						retrying={versions.isFetching}
					/>
				)}
				{versions.isSuccess &&
					(versionRows.length === 0 ? (
						<HistoryEmpty
							title={
								versionFilter === "all"
									? "No harness versions yet"
									: "No versions with this status"
							}
							description={
								versionFilter === "all"
									? "A version appears after this tedi's first run."
									: "Choose another status to see more."
							}
						/>
					) : (
						<ul className="m-0 grid list-none gap-0.5 p-0">
							{versionRows.map((version) => (
								<HarnessVersionRow
									key={version.id}
									version={version}
									tediId={tediId}
								/>
							))}
						</ul>
					))}
			</div>

			<div data-slot="harness-eval-runs" className="grid min-w-0 gap-1.5">
				<Text as="span" role="label" tone="secondary">
					Eval runs
				</Text>
				<SegmentedControl
					ariaLabel="Filter eval runs by result"
					value={runFilter}
					onValueChange={setRunFilter}
					options={RUN_FILTERS}
					compact
				/>
				{runs.isPending && <ListSkeleton rows={2} />}
				{runs.isError && (
					<LoadError
						title={
							isAuthorizationError(runs.error)
								? "Eval runs are not readable with your access"
								: "Eval runs could not be loaded"
						}
						error={runs.error}
						onRetry={() => {
							void runs.refetch();
						}}
						retrying={runs.isFetching}
					/>
				)}
				{runs.isSuccess &&
					(runRows.length === 0 ? (
						<HistoryEmpty
							title={
								runFilter === "all"
									? "No eval runs yet"
									: "No eval runs with this result"
							}
							description={
								runFilter === "all"
									? "Evaluations that score a harness version show up here."
									: "Choose another result to see more."
							}
						/>
					) : (
						<ul className="m-0 grid list-none gap-0.5 p-0">
							{runRows.map((run) => (
								<EvalRunRow key={run.id} run={run} tediId={tediId} />
							))}
						</ul>
					))}
			</div>
		</PageSection>
	);
}
