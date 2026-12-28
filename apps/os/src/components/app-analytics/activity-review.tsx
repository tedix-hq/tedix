import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { formatDurationMs } from "@/lib/time";
import { formatPercent } from "@/lib/format";
import type { PrincipalDescriptor } from "@tedix/api-contract/schemas/execution-drilldown-schemas";
import type { HumanActivityReview } from "@tedix/api-contract/schemas/tedi-observability-schemas";
import { Badge } from "@/components/kumo/badge";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Meter } from "@/components/kumo/meter";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	ActivityReviewRow,
	traceEvidenceCoverageLabel,
	traceEvidenceCoverageVariant,
	traceFreshnessCoverageLabel,
	traceFreshnessCoverageVariant,
} from "./activity-review-row";

// =============================================================================
// Recent Activity (audit-backed "who") + per-trace cross-lane drilldown
// =============================================================================

function principalTitle(principal: PrincipalDescriptor | null): string {
	if (!principal) return "Unknown";
	const secondary = principal.secondary ? ` · ${principal.secondary}` : "";
	return `${principal.type}:${principal.id}${secondary}`;
}

export function PrincipalName({
	principal,
	muted = false,
}: {
	principal: PrincipalDescriptor | null;
	muted?: boolean;
}) {
	if (!principal) {
		return (
			<Text as="span" role="label" tone="secondary">
				Unknown
			</Text>
		);
	}
	return (
		<Text
			as="span"
			role="label"
			tone={muted ? "secondary" : "default"}
			title={principalTitle(principal)}
		>
			{principal.label}
		</Text>
	);
}

export function HumanActivityReviewSection({
	review,
}: {
	review: HumanActivityReview;
}) {
	const [limit, setLimit] = useState(8);
	const warningText = review.coverage.warnings.length
		? `${review.coverage.warnings.length} coverage ${review.coverage.warnings.length === 1 ? "flag" : "flags"}`
		: "fully hydrated";
	const traceCoverage = review.coverage.traceEvidence;
	const traceFreshness = review.coverage.traceFreshness;
	const securityPosture = review.coverage.securityPosture;
	const traceCoverageTitle = [
		`${traceCoverage.proofLinkedGroups}/${review.coverage.totalGroups} episodes have at least MCP-level trace proof`,
		`${traceCoverage.auditOnlyGroups} audit-only`,
		`${traceCoverage.missingTraceGroups} missing trace`,
		traceCoverage.warnings.length
			? `warnings: ${traceCoverage.warnings.join(", ")}`
			: null,
	]
		.filter(Boolean)
		.join(" · ");
	const traceFreshnessTitle = [
		`${traceFreshness.freshGroups}/${traceFreshness.proofGroups} proof-linked episodes arrived within ${formatDurationMs(traceFreshness.targetMaxLagMs) ?? "—"}`,
		traceFreshness.staleGroups ? `${traceFreshness.staleGroups} stale` : null,
		traceFreshness.missingProofTimestampGroups
			? `${traceFreshness.missingProofTimestampGroups} missing proof timestamp`
			: null,
		traceFreshness.maxLagMs != null
			? `max lag ${formatDurationMs(traceFreshness.maxLagMs) ?? "—"}`
			: null,
		traceFreshness.warnings.length
			? `warnings: ${traceFreshness.warnings.join(", ")}`
			: null,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex flex-wrap items-center gap-2">
					Activity Review
					<Badge variant="outline" className="ml-1 font-normal">
						{review.groups.length} episodes
					</Badge>
					<Badge variant="secondary" className="font-normal">
						{warningText}
					</Badge>
					<Badge
						variant={securityPosture.deniedEvents > 0 ? "error" : "outline"}
						className="font-normal"
						title={
							securityPosture.denialReasons.length > 0
								? `Denied: ${securityPosture.denialReasons.join(", ")}`
								: "No MCP calls were blocked before running in this window"
						}
					>
						{securityPosture.deniedEvents} denied
					</Badge>
					<Badge
						variant={traceEvidenceCoverageVariant(traceCoverage.status)}
						className="font-normal"
						title={traceCoverageTitle}
					>
						trace proof {formatPercent(traceCoverage.proofCoverageRate)}
					</Badge>
					<Badge
						variant={traceFreshnessCoverageVariant(traceFreshness.status)}
						className="font-normal"
						title={traceFreshnessTitle}
					>
						fresh proof {formatPercent(traceFreshness.freshnessRate)}
					</Badge>
				</CardTitle>
			</CardHeader>
			<CardContent flush>
				<div className="space-y-3 border-kumo-line border-t px-4 py-3">
					<div>
						<div className="mb-2 flex items-center justify-between gap-3">
							<Text as="span" role="label" tone="secondary">
								Trace proof target{" "}
								{formatPercent(traceCoverage.targetCoverageRate)}
							</Text>
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="tabular-nums"
								title={traceCoverageTitle}
							>
								{traceEvidenceCoverageLabel(traceCoverage)}
							</Text>
						</div>
						<Meter
							label="Trace proof coverage"
							hideLabel
							value={Math.round(traceCoverage.proofCoverageRate * 100)}
							className="h-2"
						/>
					</div>
					<div>
						<div className="mb-2 flex items-center justify-between gap-3">
							<Text as="span" role="label" tone="secondary">
								Trace proof freshness target {"<= "}
								{formatDurationMs(traceFreshness.targetMaxLagMs) ?? "—"}
							</Text>
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="tabular-nums"
								title={traceFreshnessTitle}
							>
								{traceFreshnessCoverageLabel(traceFreshness)}
							</Text>
						</div>
						<Meter
							label="Trace proof freshness"
							hideLabel
							value={Math.round(traceFreshness.freshnessRate * 100)}
							className="h-2"
						/>
					</div>
				</div>
				<Collection appearance="inline" aria-label="Activity review episodes">
					{review.groups.slice(0, limit).map((group) => (
						<ActivityReviewRow
							key={group.id}
							group={group}
							PrincipalName={PrincipalName}
						/>
					))}
				</Collection>
				{review.groups.length > 8 && (
					<div className="flex flex-wrap items-center gap-2">
						<Text role="label" tone="secondary">
							Showing {Math.min(limit, review.groups.length)} of{" "}
							{review.groups.length} episodes
						</Text>
						{limit < review.groups.length ? (
							<Button
								variant="outline"
								size="sm"
								onClick={() => setLimit((n) => n + 8)}
							>
								Show more episodes
							</Button>
						) : (
							<Button variant="outline" size="sm" onClick={() => setLimit(8)}>
								Show fewer episodes
							</Button>
						)}
					</div>
				)}
			</CardContent>
		</Card>
	);
}
