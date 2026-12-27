import type { GrowthSnapshot } from "@tedix/api-contract/contracts/growth-snapshots";
import type { ExpertiseLevel } from "@tedix/api-contract/schemas/memory-graph";
import type { MetricTileMeasured } from "@tedix/api-contract/schemas/metric-tile";
import type { BadgeVariant } from "@/components/kumo/badge";
import { formatCount, formatNumber, formatPercent } from "@/lib/format";
import { absoluteDate } from "@/lib/time";

/** One expertise row, already resolved to something nameable. */
export interface ExpertiseRow {
	id: string;
	domainId: string;
	domainName: string | null;
	factCount: number;
	avgConfidence: number;
	competenceScore: number;
	expertiseLevel: ExpertiseLevel;
	lastActivityAt: string | null;
}

/** The shape the expertise read returns, narrowed to what this surface uses. */
interface ExpertiseInput {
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
 * Keep unnamed domains visible because they still represent competence claims.
 * Ties break on domain id so the ordering is total and stable.
 */
export function expertiseRows(
	expertise: readonly ExpertiseInput[],
): ExpertiseRow[] {
	return expertise
		.map((entry) => ({
			id: entry.id,
			domainId: entry.domainId,
			domainName: entry.domainName || null,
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

/** Format each weekly metric by unit and retain its snapshot provenance. */
export function growthMetricRows(snapshot: GrowthSnapshot): GrowthMetricRow[] {
	const metrics = snapshot.metrics;
	const provenance = {
		state: "measured" as const,
		window: `week of ${absoluteDate(snapshot.snapshotDate)}`,
		source: "weekly summary",
	};
	const row = (id: string, label: string, value: string): GrowthMetricRow => ({
		id,
		tile: { ...provenance, label, value },
	});
	return [
		row("facts", "Facts", formatCount(metrics.facts)),
		row(
			"avg-confidence",
			"Average sureness",
			formatPercent(metrics.avgConfidence),
		),
		row("domains", "Topics", formatCount(metrics.domains)),
		row("skills", "Skills", formatCount(metrics.skills)),
		row(
			"avg-revision",
			"Average changes per skill",
			formatNumber(metrics.avgRevision, {
				minimumFractionDigits: 1,
				maximumFractionDigits: 1,
			}),
		),
		row("muscles", "Routines", formatCount(metrics.muscles)),
		row(
			"avg-usage",
			"Average uses per routine",
			formatNumber(metrics.avgUsage, {
				minimumFractionDigits: 1,
				maximumFractionDigits: 1,
			}),
		),
		row(
			"autonomy-rate",
			"Done without asking",
			formatPercent(metrics.autonomyRate),
		),
	];
}

/** Compare the dated domain count with the count from a successful live read. */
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
