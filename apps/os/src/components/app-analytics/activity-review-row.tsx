import { formatDurationMs } from "@/lib/time";
import { formatPercent } from "@/lib/format";
import type { PrincipalDescriptor } from "@tedix/api-contract/schemas/execution-drilldown-schemas";
import type {
	ActivityReviewGroup,
	HumanActivityReview,
} from "@tedix/api-contract/schemas/tedi-observability-schemas";
import { Lightbulb } from "@phosphor-icons/react";
import type { ComponentType } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Text } from "@/components/kumo/text";
import {
	coverageLabel,
	coverageTitle,
	formatActivityTime,
	UUID_LIKE,
} from "./format";

export function traceEvidenceCoverageVariant(
	status: HumanActivityReview["coverage"]["traceEvidence"]["status"],
): BadgeVariant {
	switch (status) {
		case "met":
			return "primary";
		case "warning":
			return "secondary";
		case "breach":
			return "error";
		case "no_data":
			return "outline";
	}
}

export function traceFreshnessCoverageVariant(
	status: HumanActivityReview["coverage"]["traceFreshness"]["status"],
): BadgeVariant {
	switch (status) {
		case "met":
			return "primary";
		case "warning":
			return "secondary";
		case "breach":
			return "error";
		case "no_data":
			return "outline";
	}
}

export function traceEvidenceCoverageLabel(
	coverage: HumanActivityReview["coverage"]["traceEvidence"],
) {
	if (coverage.status === "no_data") return "no activity in window";
	return `${coverage.proofLinkedGroups}/${coverage.proofLinkedGroups + coverage.auditOnlyGroups + coverage.missingTraceGroups} episodes linked`;
}

export function traceFreshnessCoverageLabel(
	coverage: HumanActivityReview["coverage"]["traceFreshness"],
) {
	if (coverage.status === "no_data") return "no proof-linked episodes";
	return `${coverage.freshGroups}/${coverage.proofGroups} fresh`;
}

export function ActivityReviewRow({
	group,
	PrincipalName,
}: {
	group: ActivityReviewGroup;
	PrincipalName: ComponentType<{
		principal: PrincipalDescriptor | null;
		muted?: boolean;
	}>;
}) {
	const warning = coverageLabel(group.identityCoverage);
	const traceProof = traceEvidenceLabel(group.traceEvidence.status);
	const cognition = group.traceEvidence.cognition;
	// The API sends this placeholder when there is no summary to display.
	const showCognition = cognition.summary !== "No cognitive evidence linked.";
	const denied = group.securityPosture.deniedEvents > 0;
	return (
		<li className="space-y-2 px-4 py-3">
			<div className="flex flex-wrap items-center gap-2">
				<Text as="span" role="label" weight="medium">
					{group.title}
				</Text>
				<Badge variant={denied || group.errorEvents > 0 ? "error" : "primary"}>
					{denied
						? `${group.securityPosture.deniedEvents} denied`
						: group.errorEvents > 0
							? `${group.errorEvents} error`
							: "OK"}
				</Badge>
				{group.securityPosture.denialReasons.map((reason) => (
					<Badge
						key={reason}
						variant="outline"
						className="font-normal"
						title={[
							...group.securityPosture.mcpMethods,
							...group.securityPosture.riskTiers,
						].join(" · ")}
					>
						{reason.replaceAll("_", " ")}
					</Badge>
				))}
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="ml-auto tabular-nums"
				>
					{formatActivityTime(group.endedAt)}
				</Text>
			</div>
			<div className="type-tedix-caption flex flex-wrap items-center gap-x-2 gap-y-1 text-kumo-subtle">
				<PrincipalName principal={group.subject ?? group.actor} muted />
				{group.agent && (
					<>
						<span>-&gt;</span>
						<PrincipalName principal={group.agent} muted />
					</>
				)}
				<span>·</span>
				<span>{group.totalEvents} audit events</span>
				<span>·</span>
				<span>
					{group.evidence.payloadsConfigured
						? "call details on"
						: "call details off"}
				</span>
				<span>·</span>
				<span
					title={[
						...group.traceEvidence.warnings,
						...(group.traceEvidence.cloudflare.sampled
							? [
									`Cloudflare trace ${group.traceEvidence.cloudflare.traceId}; ${group.traceEvidence.cloudflare.serviceNames.join(", ")}`,
								]
							: []),
					].join(", ")}
				>
					{traceProof}
					{group.traceEvidence.mcpEvents > 0
						? ` · ${group.traceEvidence.mcpEvents} mcp`
						: ""}
					{group.traceEvidence.cognitiveEvents > 0
						? ` · ${group.traceEvidence.cognitiveEvents} cognitive`
						: ""}
					{group.traceEvidence.cloudflare.sampled
						? ` · ${group.traceEvidence.cloudflare.spanCount} CF spans`
						: ""}
				</span>
				{warning && (
					<>
						<span>·</span>
						<span title={coverageTitle(group.identityCoverage)}>{warning}</span>
					</>
				)}
			</div>
			{showCognition && (
				<div
					className="type-tedix-caption flex flex-wrap items-center gap-x-2 gap-y-1 text-kumo-subtle"
					title={cognitionEvidenceTitle(cognition)}
				>
					<Lightbulb size={14} aria-hidden className="text-kumo-link" />
					<span>{cognition.summary}</span>
				</div>
			)}
			{group.topTools.length > 0 && (
				<div className="flex flex-wrap gap-1.5">
					{group.topTools.map((tool) => (
						<Badge
							key={tool.tool.toolName}
							variant="outline"
							className="font-normal"
							title={tool.tool.toolName}
						>
							{tool.tool.label} x{tool.count}
						</Badge>
					))}
				</div>
			)}
		</li>
	);
}

function cognitionEvidenceTitle(
	cognition: ActivityReviewGroup["traceEvidence"]["cognition"],
) {
	const parts = [
		formatEvidenceIdSummary("Retrieved facts", cognition.retrievedFactIds),
		formatEvidenceIdSummary("Cited facts", cognition.citedFactIds),
		formatEvidenceIdSummary("Ignored facts", cognition.ignoredFactIds),
		formatEvidenceIdSummary("Decisions", cognition.decisionIds),
		latestDecisionTitle(cognition.latestDecision),
		retrievalEvidenceTitle(cognition.retrieval),
		graphEvidenceTitle(cognition.graph),
		cognition.warnings.length
			? `Warnings: ${cognition.warnings.join(", ")}`
			: null,
	];
	return parts.filter(Boolean).join("\n");
}

function formatEvidenceIdSummary(label: string, ids: string[]): string {
	if (ids.length === 0) return `${label}: none`;
	const preview = ids.slice(0, 4).map(shortEvidenceId).join(", ");
	const more = ids.length > 4 ? `, +${ids.length - 4} more` : "";
	return `${label}: ${ids.length} (${preview}${more})`;
}

function shortEvidenceId(value: string): string {
	const trimmed = value.trim();
	if (!trimmed) return "blank";
	if (trimmed.length <= 18 && !UUID_LIKE.test(trimmed)) return trimmed;
	return `${trimmed.slice(0, 8)}...${trimmed.slice(-4)}`;
}

function latestDecisionTitle(
	decision: ActivityReviewGroup["traceEvidence"]["cognition"]["latestDecision"],
): string {
	if (!decision) return "Latest decision: none";
	const confidence =
		decision.confidence == null
			? null
			: `confidence ${formatPercent(decision.confidence)}`;
	const status = decision.outcomeStatus ?? "pending";
	return [
		`Latest decision: ${shortEvidenceId(decision.id)}`,
		decision.category,
		status,
		confidence,
		decision.source,
	]
		.filter(Boolean)
		.join(" · ");
}

function retrievalEvidenceTitle(
	retrieval: ActivityReviewGroup["traceEvidence"]["cognition"]["retrieval"],
): string {
	const parts = [
		retrieval.topK == null ? null : `topK ${retrieval.topK}`,
		retrieval.returnedCount == null
			? null
			: `${retrieval.returnedCount} returned`,
		retrieval.vectorEnabled == null
			? null
			: retrieval.vectorEnabled
				? "vector on"
				: "vector off",
		retrieval.vectorMs == null
			? null
			: `vector ${formatDurationMs(retrieval.vectorMs) ?? "—"}`,
		retrieval.hydrateFactsMs == null
			? null
			: `hydrate ${formatDurationMs(retrieval.hydrateFactsMs) ?? "—"}`,
	].filter(Boolean);
	return parts.length ? `Retrieval: ${parts.join(" · ")}` : "Retrieval: none";
}

function graphEvidenceTitle(
	graph: ActivityReviewGroup["traceEvidence"]["cognition"]["graph"],
): string {
	const projected = formatEvidenceIdSummary(
		"projected decisions",
		graph.projectedDecisionIds,
	);
	return `Graph: ${graph.status}; ${projected}`;
}

function traceEvidenceLabel(
	status: ActivityReviewGroup["traceEvidence"]["status"],
) {
	switch (status) {
		case "retrieval_decision_linked":
			return "retrieval+decision proof";
		case "cognitive_linked":
			return "memory and decision records";
		case "runtime_linked":
			return "runtime proof";
		case "mcp_linked":
			return "mcp proof";
		case "audit_only":
			return "audit only";
		case "missing_trace":
			return "trace missing";
	}
}
