import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type {
	HarnessEvalRun,
	HarnessPromotionStatus,
	HarnessVersion,
} from "@tedix/api-contract/schemas/harness-version";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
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
import { isAuthorizationError } from "@/lib/orpc-error";
import {
	harnessEvalRunsQueryOptions,
	harnessVersionsQueryOptions,
} from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";

/*
 * Read-only history of a tedi's harness (its instructions, model and tool
 * setup). Access: both reads need the `mcp:tedis.read` scope and a tedi owned
 * by the caller's organization, so any member can read them. Promoting a
 * version is a separate write (`mcp:tedis.write`) and is not offered here.
 */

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

export function filterVersions(
	versions: readonly HarnessVersion[],
	filter: VersionFilter,
): HarnessVersion[] {
	return newestFirst(versions).filter(
		(version) => filter === "all" || version.promotionStatus === filter,
	);
}

export function filterRuns(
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

export function HarnessVersionRow({ version }: { version: HarnessVersion }) {
	useOsFormattingPreferences();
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
		</li>
	);
}

export function EvalRunRow({ run }: { run: HarnessEvalRun }) {
	useOsFormattingPreferences();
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

/** Harness versions and eval runs for one tedi, newest first. Read-only. */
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
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Harness</SectionTitle>
					<SectionDescription>
						Each time this tedi's setup changes it gets a new version, and
						evaluations score it. Newest first. Promotion happens elsewhere.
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
								<HarnessVersionRow key={version.id} version={version} />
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
								<EvalRunRow key={run.id} run={run} />
							))}
						</ul>
					))}
			</div>
		</PageSection>
	);
}
