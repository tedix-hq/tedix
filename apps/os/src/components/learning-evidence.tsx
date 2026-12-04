import { GraduationCap } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { GrowthSnapshot } from "@tedix/api-contract/contracts/growth-snapshots";
import type { ExpertiseLevel } from "@tedix/api-contract/schemas/memory-graph";
import type { MetricTileMeasured } from "@tedix/api-contract/schemas/metric-tile";
import { useMemo } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Meter } from "@/components/kumo/meter";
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
	formatNumber,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import {
	latestGrowthSnapshotQueryOptions,
	tediExpertiseQueryOptions,
} from "@/lib/os-query-options";
import { absoluteDate, absoluteTime, relativeTime } from "@/lib/time";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** One expertise row, already resolved to something nameable. */
export interface ExpertiseRow {
	id: string;
	domainId: string;
	domainName: string;
	factCount: number;
	avgConfidence: number;
	competenceScore: number;
	expertiseLevel: ExpertiseLevel;
	lastActivityAt: string | null;
}

/** The shape the expertise read returns, narrowed to what this surface uses. */
export interface ExpertiseInput {
	id: string;
	domainId: string;
	domainName?: string | null;
	factCount: number;
	avgConfidence: number;
	competenceScore: number;
	expertiseLevel: ExpertiseLevel;
	lastActivityAt?: string | null;
}

/**
 * Rank domains by weighted competence, strongest first.
 *
 * `domainName` is nullable in the contract; an unnamed domain is labeled by
 * its id rather than dropped, because a hidden domain is a hidden competence
 * claim. Ties break on domain id so the ordering is total and stable.
 */
export function expertiseRows(
	expertise: readonly ExpertiseInput[],
): ExpertiseRow[] {
	return expertise
		.map((entry) => ({
			id: entry.id,
			domainId: entry.domainId,
			domainName: entry.domainName ?? `domain ${entry.domainId.slice(0, 8)}`,
			factCount: entry.factCount,
			avgConfidence: entry.avgConfidence,
			competenceScore: entry.competenceScore,
			expertiseLevel: entry.expertiseLevel,
			lastActivityAt: entry.lastActivityAt ?? null,
		}))
		.sort(
			(a, b) =>
				b.competenceScore - a.competenceScore ||
				b.factCount - a.factCount ||
				a.domainId.localeCompare(b.domainId),
		);
}

export const EXPERTISE_LEVEL_VARIANTS: Record<ExpertiseLevel, BadgeVariant> = {
	novice: "outline",
	familiar: "secondary",
	proficient: "info",
	expert: "success",
};

export interface GrowthMetricRow {
	id: string;
	tile: MetricTileMeasured;
}

/**
 * The weekly cognitive snapshot, projected into labeled stats.
 *
 * `autonomyRate` is a RATE (0..1) while everything else is a count or an
 * average — rendering them in one undifferentiated grid is how a 0.64 gets
 * read as "64 things". Each row therefore formats in its own dialect, and
 * every tile states the week it photographs and the cron that wrote it.
 */
export function growthMetricRows(snapshot: GrowthSnapshot): GrowthMetricRow[] {
	const metrics = snapshot.metrics;
	const provenance = {
		state: "measured" as const,
		window: `week of ${snapshot.snapshotDate}`,
		source: "weekly cognitive snapshot",
	};
	const row = (id: string, label: string, value: string): GrowthMetricRow => ({
		id,
		tile: { ...provenance, label, value },
	});
	return [
		row("facts", "Facts", formatCount(metrics.facts)),
		row(
			"avg-confidence",
			"Avg confidence",
			formatPercent(metrics.avgConfidence),
		),
		row("domains", "Domains", formatCount(metrics.domains)),
		row("skills", "Skills", formatCount(metrics.skills)),
		row(
			"avg-revision",
			"Avg skill revision",
			formatNumber(metrics.avgRevision, {
				minimumFractionDigits: 1,
				maximumFractionDigits: 1,
			}),
		),
		row("muscles", "Muscle memories", formatCount(metrics.muscles)),
		row(
			"avg-usage",
			"Avg muscle usage",
			formatNumber(metrics.avgUsage, {
				minimumFractionDigits: 1,
				maximumFractionDigits: 1,
			}),
		),
		row("autonomy-rate", "Autonomy rate", formatPercent(metrics.autonomyRate)),
	];
}

/**
 * Whether the weekly snapshot still describes the live expertise read.
 *
 * The snapshot is a photo taken on `snapshotDate`; expertise is read live. A
 * surface that stacks the two without saying which is which invites the
 * operator to read a stale count as current, so the drift is stated instead.
 */
export function snapshotDrift(
	snapshot: GrowthSnapshot | null | undefined,
	liveDomainCount: number,
): { drifted: boolean; snapshotDomains: number } | null {
	if (!snapshot) return null;
	return {
		drifted: snapshot.metrics.domains !== liveDomainCount,
		snapshotDomains: snapshot.metrics.domains,
	};
}

// ---------------------------------------------------------------------------
// Presentational subcomponents (exported for tests)
// ---------------------------------------------------------------------------

export function ExpertiseDomainRow({ row }: { row: ExpertiseRow }) {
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
					{row.domainName}
				</Text>
			</span>
			<Meter
				aria-hidden
				label={`${row.domainName} competence`}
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

export function ExpertiseEmpty() {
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

export function GrowthSnapshotPanel({
	snapshot,
}: {
	snapshot: GrowthSnapshot;
}) {
	useOsFormattingPreferences();
	return (
		<MetricGrid
			appearance="bounded"
			aria-label="Learning growth summary"
			columns={4}
		>
			{growthMetricRows(snapshot).map((row) => (
				<MetricTile key={row.id} tile={row.tile} data-metric={row.id} />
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
					<SectionTitle>Learning evidence</SectionTitle>
					<SectionDescription>
						Observed expertise and the latest dated cognitive snapshot.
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
					Latest weekly cognitive snapshot
				</Text>
				{snapshot.isPending && <ListSkeleton rows={1} rowClassName="h-20" />}
				{snapshot.isError && (
					<LoadError
						title={
							snapshotRefused
								? "The growth-snapshot read was refused for this principal, so no weekly metrics are shown."
								: "Growth snapshots are unavailable"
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
						No growth snapshot has been recorded for this tedi yet — the weekly
						snapshot cron writes the first one after a full cycle.
					</Text>
				)}
				{snapshot.data && (
					<>
						<GrowthSnapshotPanel snapshot={snapshot.data} />
						<Text role="label" tone="secondary" className="m-0">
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
