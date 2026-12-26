import { GraduationCap } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { GrowthSnapshot } from "@tedix/api-contract/contracts/growth-snapshots";
import { useId, useMemo } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Meter } from "@/components/kumo/meter";
import { CopyableId } from "@/components/kumo/page-shell";
import { MetricGrid } from "@/components/kumo/metric-grid";
import { MetricTile } from "@/components/metric-tile";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	formatCount,
	sentenceCase,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import {
	latestGrowthSnapshotQueryOptions,
	tediExpertiseQueryOptions,
} from "@/lib/query-options/memory";
import { absoluteDate, absoluteTime, relativeTime } from "@/lib/time";
import {
	EXPERTISE_LEVEL_VARIANTS,
	type ExpertiseRow,
	expertiseRows,
	growthMetricRows,
	snapshotDrift,
} from "./learning-evidence-helpers";

export {
	EXPERTISE_LEVEL_VARIANTS,
	type ExpertiseRow,
	expertiseRows,
	type GrowthMetricRow,
} from "./learning-evidence-helpers";

function ExpertiseDomainRow({ row }: { row: ExpertiseRow }) {
	useOsFormattingPreferences();
	const filled = Math.max(
		0,
		Math.min(100, Math.round(row.competenceScore * 100)),
	);
	return (
		<li
			data-domain={row.domainId}
			className="grid min-w-0 gap-1 rounded-lg px-3 py-2"
		>
			<span className="flex min-w-0 flex-wrap items-center gap-1.5">
				<Badge
					variant={EXPERTISE_LEVEL_VARIANTS[row.expertiseLevel]}
					data-level={row.expertiseLevel}
				>
					{sentenceCase(row.expertiseLevel)}
				</Badge>
				<Text
					as="strong"
					role="body"
					tone="strong"
					weight="medium"
					className="min-w-0 truncate"
				>
					{row.domainName || "Domain name unavailable"}
				</Text>
				{!row.domainName && (
					<CopyableId value={row.domainId} label="domain ID" />
				)}
			</span>
			<Meter
				aria-hidden
				label={`${row.domainName || "Domain"} competence`}
				hideLabel
				value={filled}
				data-filled={filled}
				trackClassName="h-1.5"
				indicatorClassName={
					row.expertiseLevel === "expert"
						? "from-kumo-success via-kumo-success to-kumo-success"
						: "from-kumo-info via-kumo-info to-kumo-info"
				}
			/>
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				competence {formatPercent(row.competenceScore)} ·{" "}
				{formatCount(row.factCount)} {row.factCount === 1 ? "fact" : "facts"} ·{" "}
				{formatPercent(row.avgConfidence)} avg confidence
				{row.lastActivityAt ? (
					<>
						{" · active "}
						<time
							dateTime={row.lastActivityAt}
							title={absoluteTime(row.lastActivityAt)}
						>
							{relativeTime(row.lastActivityAt)}
						</time>
					</>
				) : null}
			</Text>
		</li>
	);
}

function ExpertiseEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<GraduationCap size={20} />
				</EmptyMedia>
				<EmptyTitle>No domain expertise yet</EmptyTitle>
				<EmptyDescription>
					Expertise is derived from the facts a tedi has learned and actually
					used. Domains appear here as memory accumulates — not from a title or
					a role assignment.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

function GrowthSnapshotPanel({
	snapshot,
	provenanceId,
}: {
	snapshot: GrowthSnapshot;
	/** The dated line under the grid, so every tile need not repeat it. */
	provenanceId: string;
}) {
	useOsFormattingPreferences();
	return (
		<MetricGrid
			appearance="bounded"
			aria-label="Learning growth summary"
			columns={4}
		>
			{growthMetricRows(snapshot).map((row) => (
				<MetricTile
					key={row.id}
					tile={row.tile}
					sharedProvenanceId={provenanceId}
					data-metric={row.id}
				/>
			))}
		</MetricGrid>
	);
}

// ---------------------------------------------------------------------------
// Section component
// ---------------------------------------------------------------------------

/**
 * What this tedi has actually learned: live per-domain expertise plus the most
 * recent weekly cognitive snapshot.
 *
 * The two reads are deliberately NOT blended into one number set — expertise
 * is current and the snapshot is dated, so each carries its own provenance.
 */
export function LearningEvidence({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const provenanceId = useId();
	const expertise = useQuery({
		...tediExpertiseQueryOptions(tediId),
		staleTime: 60_000,
	});

	const snapshot = useQuery({
		...latestGrowthSnapshotQueryOptions(tediId),
		staleTime: 60_000,
	});

	const rows = useMemo(
		() => expertiseRows(expertise.data?.expertise ?? []),
		[expertise.data],
	);
	// Drift compares a LIVE count against a dated one, so it may only be stated
	// when the live read actually succeeded. Otherwise `rows` is [] for want of
	// data and the surface prints "live expertise now covers 0 domains"
	// directly beneath "expertise is not readable" — a measurement invented
	// from a read that never happened.
	const drift = expertise.isSuccess
		? snapshotDrift(snapshot.data, rows.length)
		: null;
	const expertiseRefused = isAuthorizationError(expertise.error);
	const snapshotRefused = isAuthorizationError(snapshot.error);

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Learning</SectionTitle>
					<SectionDescription>
						What this tedi has practised and its latest progress summary.
					</SectionDescription>
				</SectionHeading>
				{/* Absent, not zero, until the read lands: a confident 0 beside a
				pending or refused read is a claim the surface cannot support. */}
				{expertise.isSuccess ? (
					<Badge variant="secondary">{rows.length}</Badge>
				) : null}
			</SectionHeader>

			{expertise.isPending && <ListSkeleton rows={2} />}
			{expertise.isError && (
				<LoadError
					title={
						expertiseRefused
							? "Expertise is not readable with your access"
							: "Expertise is unavailable"
					}
					error={expertise.error}
					onRetry={() => {
						void expertise.refetch();
					}}
					retrying={expertise.isFetching}
				/>
			)}
			{expertise.data &&
				(rows.length === 0 ? (
					<ExpertiseEmpty />
				) : (
					<ul className="m-0 grid list-none gap-0.5 p-0">
						{rows.map((row) => (
							<ExpertiseDomainRow key={row.id} row={row} />
						))}
					</ul>
				))}

			<div className="grid min-w-0 gap-1.5">
				<Text as="span" role="label" tone="secondary">
					Latest weekly summary
				</Text>
				{snapshot.isPending && <ListSkeleton rows={1} rowClassName="h-20" />}
				{snapshot.isError && (
					<LoadError
						title={
							snapshotRefused
								? "You do not have access to this tedi's weekly summary"
								: "The weekly summary could not be loaded"
						}
						error={snapshot.error}
						onRetry={() => {
							void snapshot.refetch();
						}}
						retrying={snapshot.isFetching}
					/>
				)}
				{snapshot.isSuccess && snapshot.data === null && (
					<Text role="body" tone="secondary" className="m-0">
						No weekly summary yet. The first one appears after this tedi has
						worked for a full week.
					</Text>
				)}
				{snapshot.data && (
					<>
						<GrowthSnapshotPanel
							snapshot={snapshot.data}
							provenanceId={provenanceId}
						/>
						<Text
							id={provenanceId}
							role="label"
							tone="secondary"
							className="m-0"
						>
							Snapshot taken {absoluteDate(snapshot.data.snapshotDate)}. It is a
							dated photo, not a live read.
							{drift?.drifted
								? ` Live expertise now covers ${formatCount(rows.length)} ${
										rows.length === 1 ? "domain" : "domains"
									} against ${formatCount(drift.snapshotDomains)} in the snapshot.`
								: ""}
						</Text>
					</>
				)}
			</div>
		</PageSection>
	);
}
