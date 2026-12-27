import { useQuery } from "@tanstack/react-query";
import type { HarnessPromotionStatus } from "@tedix/api-contract/schemas/harness-promotion";
import type { TraceBundleOutcome } from "@tedix/api-contract/schemas/harness-trace-bundle";
import type { HarnessVersion } from "@tedix/api-contract/schemas/harness-version";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { plainToolTitle } from "@/lib/approval-titles";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import {
	harnessCompareQueryOptions,
	harnessTraceBundlesQueryOptions,
	harnessVersionsQueryOptions,
} from "@/lib/query-options/harness";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	Created,
	HistoryEmpty,
	newestFirst,
	shortValue,
} from "./harness-history-display";
import {
	AdvanceVersion,
	canAdvanceVersion,
	HarnessPromotionGate,
	PROMOTION_STATUS,
} from "./harness-history-promotion";

type VersionFilter = "all" | HarnessPromotionStatus;

function filterVersions(
	versions: readonly HarnessVersion[],
	filter: VersionFilter,
): HarnessVersion[] {
	return newestFirst(versions).filter(
		(version) => filter === "all" || version.promotionStatus === filter,
	);
}

const VERSION_FILTERS: { value: VersionFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "active", label: "In use" },
	{ value: "promoted", label: "Approved" },
	{ value: "canary", label: "Being tried out" },
	{ value: "proposed", label: "Suggested" },
	{ value: "rejected", label: "Rejected" },
];

const DIFF_STATUS = {
	added: "Added",
	removed: "Removed",
	changed: "Changed",
} as const;

const BUNDLE_OUTCOME: Record<
	TraceBundleOutcome,
	{ label: string; variant: BadgeVariant }
> = {
	success: { label: "Succeeded", variant: "success" },
	partial: { label: "Partly done", variant: "warning" },
	failure: { label: "Failed", variant: "warning" },
	escalated: { label: "Passed to a person", variant: "info" },
	aborted: { label: "Stopped", variant: "secondary" },
	unknown: { label: "Result not recorded", variant: "outline" },
};

/** Recent runs (trace bundles) recorded under one harness version. */
function HarnessTraceBundles({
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
							? "You do not have access to these runs"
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
										Run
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
function HarnessVersionDetails({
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
	return (
		<div data-slot="harness-version-details" className="grid min-w-0 gap-2">
			<HarnessTraceBundles tediId={tediId} versionId={versionId} />
			<div data-slot="harness-compare" className="grid min-w-0 gap-1">
				<Text as="span" role="label" tone="secondary">
					Compared with the setup in use
				</Text>
				{compare.isPending && <ListSkeleton rows={1} />}
				{compare.isError && (
					<LoadError
						title={
							isAuthorizationError(compare.error)
								? "You do not have access to this comparison"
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
							This tedi has no setup in use to compare with.
						</Text>
					) : compare.data.componentDiffs.length === 0 ? (
						<Text as="span" role="label" tone="secondary">
							Nothing differs from version {compare.data.base.version}.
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
										{plainToolTitle(diff.component)}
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
			<HarnessPromotionGate tediId={tediId} versionId={versionId} />
		</div>
	);
}

function HarnessVersionRow({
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
				{formatCount(Object.keys(version.components).length)}{" "}
				{Object.keys(version.components).length === 1 ? "part" : "parts"} ·{" "}
				<Created at={version.createdAt} />
				{version.reason ? ` · ${version.reason}` : ""}
			</Text>
			{tediId && canAdvanceVersion(role, version.promotionStatus) && (
				<AdvanceVersion version={version} />
			)}
			{tediId && (
				<>
					<Button
						type="button"
						variant="link"
						size="sm"
						aria-expanded={open}
						onClick={() => setOpen((value) => !value)}
						className="w-fit"
					>
						{open ? "Hide details" : "Details and recent runs"}
					</Button>
					{open && (
						<HarnessVersionDetails tediId={tediId} versionId={version.id} />
					)}
				</>
			)}
		</li>
	);
}

export function HarnessVersions({ tediId }: { tediId: string }) {
	const [versionFilter, setVersionFilter] = useState<VersionFilter>("all");
	const versions = useQuery({
		...harnessVersionsQueryOptions(tediId),
		staleTime: 60_000,
	});
	const versionRows = versions.data
		? filterVersions(versions.data.versions, versionFilter)
		: [];

	return (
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
							? "You do not have access to the setup history"
							: "The setup history could not be loaded"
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
								? "No setup history yet"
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
	);
}
