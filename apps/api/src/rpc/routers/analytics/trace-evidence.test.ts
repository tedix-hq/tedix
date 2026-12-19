import { describe, expect, it } from "vite-plus/test";
import {
	markMcpTraceEvidence,
	buildTraceEvidenceSummary,
	applyDurableCognitionEvidence,
	applyCloudflareTraceEvidence,
	type RuntimeTraceEvidenceRow,
} from "./trace-evidence";
import {
	buildTraceEvidenceCoverage,
	buildTraceFreshnessCoverage,
} from "./trace-evidence-coverage";

function row(
	kind: string,
	time: string,
	payload: Record<string, unknown> = {},
): RuntimeTraceEvidenceRow {
	return {
		traceId: "trace-1",
		kind,
		createdAt: `2026-06-10T12:${time}.000Z`,
		runtimeBackend: "cloudflare-agents",
		payload,
	};
}

const retrieved = row("memory.retrieved", "01:00", {
	factIds: ["fact-a", "fact-b"],
	topK: 5,
});

describe("activity review trace evidence", () => {
	it("joins retrieval and decision evidence and infers ignored facts", () => {
		const result = buildTraceEvidenceSummary("trace-1", [
			row("run.started", "00:00"),
			retrieved,
			row("decision.recorded", "02:00", {
				rationaleRecordId: "decision-1",
				outcomeStatus: "success",
				citedFactIds: ["fact-a"],
			}),
		]);

		expect(result).toMatchObject({
			status: "retrieval_decision_linked",
			runtimeEvents: 3,
			cognitiveEvents: 2,
			hasRetrievalDecisionJoin: true,
			latestRetrievalAt: "2026-06-10T12:01:00.000Z",
			latestDecisionAt: "2026-06-10T12:02:00.000Z",
			cognition: {
				citedFactIds: ["fact-a"],
				ignoredFactIds: ["fact-b"],
				latestDecision: { id: "decision-1", source: "runtime" },
				retrieval: { topK: 5 },
				graph: { status: "not_observed" },
			},
			warnings: [],
		});
	});

	it("lets durable rationale records complete a runtime decision", () => {
		const runtimeOnly = buildTraceEvidenceSummary("trace-1", [
			retrieved,
			row("decision.recorded", "02:00", {
				rationaleRecordId: "decision-1",
				outcomeStatus: "pending",
			}),
		]);
		expect(runtimeOnly.warnings).toContain(
			"retrieval_decision_fact_join_missing",
		);

		const result = applyDurableCognitionEvidence(runtimeOnly, [
			{
				id: "decision-1",
				category: "operations",
				outcomeStatus: "success",
				confidence: 0.91,
				createdAt: "2026-06-10T12:02:00.000Z",
				completedAt: "2026-06-10T12:04:00.000Z",
				evidence: { factIds: ["fact-a"] },
			},
		]);

		expect(result).toMatchObject({
			status: "retrieval_decision_linked",
			cognition: {
				citedFactIds: ["fact-a"],
				ignoredFactIds: ["fact-b"],
				latestDecision: {
					outcomeStatus: "success",
					source: "rationale_record",
				},
			},
			warnings: [],
		});
	});

	it("never upgrades audit-only or MCP-only traces to runtime or cognitive proof", () => {
		const auditOnly = buildTraceEvidenceSummary("trace-2", []);
		expect(auditOnly).toMatchObject({
			status: "audit_only",
			warnings: ["runtime_trace_missing"],
		});

		expect(markMcpTraceEvidence(auditOnly, 4)).toMatchObject({
			status: "mcp_linked",
			mcpEvents: 4,
			runtimeEvents: 0,
			warnings: [],
		});
		const runtime = buildTraceEvidenceSummary("trace-1", [
			row("run.started", "00:00"),
		]);
		expect(markMcpTraceEvidence(runtime, 4)).toBe(runtime);

		const sampled = applyCloudflareTraceEvidence(auditOnly, {
			cloudflareTraceId: "cf-trace-1",
			durationMs: 42,
			errorCount: 0,
			serviceNames: ["tedix-mcp-production"],
			spanCount: 7,
			traceEndAt: "2026-06-10T12:00:00.042Z",
			traceStartAt: "2026-06-10T12:00:00.000Z",
		});
		expect(sampled.status).toBe("audit_only");
		expect(sampled.cloudflare).toMatchObject({
			sampled: true,
			traceId: "cf-trace-1",
		});
	});

	it("measures proof coverage and freshness against the review SLOs", () => {
		const groups = [
			{
				endedAt: "2026-06-10T12:00:00.000Z",
				traceEvidence: markMcpTraceEvidence(
					buildTraceEvidenceSummary("trace-a", []),
					2,
				),
			},
			{
				endedAt: "2026-06-10T12:10:00.000Z",
				traceEvidence: buildTraceEvidenceSummary("trace-b", [
					row("run.started", "12:00"),
				]),
			},
			{
				endedAt: "2026-06-10T12:20:00.000Z",
				traceEvidence: buildTraceEvidenceSummary("trace-c", [
					row("memory.retrieved", "34:00", { factIds: ["fact-a"] }),
					row("decision.completed", "35:00", { citedFactIds: ["fact-a"] }),
				]),
			},
			{
				endedAt: "2026-06-10T12:40:00.000Z",
				traceEvidence: buildTraceEvidenceSummary("trace-d", []),
			},
		];

		expect(buildTraceEvidenceCoverage(groups)).toMatchObject({
			status: "warning",
			proofCoverageRate: 0.75,
			proofLinkedGroups: 3,
			auditOnlyGroups: 1,
			mcpLinkedGroups: 1,
			runtimeLinkedGroups: 1,
			retrievalDecisionLinkedGroups: 1,
		});
		expect(buildTraceFreshnessCoverage(groups)).toMatchObject({
			status: "warning",
			proofGroups: 3,
			freshGroups: 2,
			staleGroups: 1,
			maxLagMs: 900000,
			latestProofAt: "2026-06-10T12:35:00.000Z",
			warnings: ["trace_proof_stale"],
		});
	});
});
