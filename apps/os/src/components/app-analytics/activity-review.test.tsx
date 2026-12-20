import { HumanActivityReviewSchema } from "@tedix/api-contract/schemas/tedi-observability-schemas";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, expect, it } from "vite-plus/test";
import { appHandlers } from "../../../dev/local-fixtures/apps-handlers";
import { HumanActivityReviewSection } from "./activity-review";

it("renders coverage badges and the episode's principals and trace evidence", () => {
	const handler = appHandlers["analytics/getHumanActivityReview"];
	assert.isDefined(handler);
	const review = HumanActivityReviewSchema.parse(
		Reflect.apply(handler, null, []),
	);
	const actor = {
		id: "person-1",
		type: "user" as const,
		label: "Review requester",
		secondary: null,
		slug: null,
		avatarUrl: null,
		unresolved: false,
	};
	const agent = {
		...actor,
		id: "agent-1",
		type: "tedi" as const,
		label: "Review agent",
	};
	review.totalEvents = 1;
	review.coverage.totalGroups = 1;
	review.coverage.traceEvidence = {
		...review.coverage.traceEvidence,
		status: "met",
		proofCoverageRate: 1,
		proofLinkedGroups: 1,
		cognitiveLinkedGroups: 1,
	};
	review.coverage.traceFreshness = {
		...review.coverage.traceFreshness,
		status: "met",
		freshnessRate: 1,
		proofGroups: 1,
		freshGroups: 1,
		maxLagMs: 0,
		latestAuditAt: review.windowStart,
		latestProofAt: review.windowStart,
	};
	review.groups.push({
		id: "episode-1",
		title: "Reviewed inventory",
		summary: "",
		startedAt: review.windowStart,
		endedAt: review.windowStart,
		totalEvents: 1,
		successfulEvents: 1,
		errorEvents: 0,
		traceId: "trace-1",
		executionId: null,
		actor,
		subject: null,
		agent,
		attribution: {
			mode: null,
			actor,
			subject: null,
			agent,
			client: null,
			summary: "",
		},
		apps: [],
		topTools: [],
		identityCoverage: {
			actorResolved: true,
			subjectPresent: false,
			subjectResolved: false,
			agentPresent: true,
			agentResolved: true,
			appResolved: true,
			toolResolved: true,
			clientPresent: false,
			warnings: [],
			warningDetails: [],
		},
		traceEvidence: {
			status: "cognitive_linked",
			mcpEvents: 1,
			runtimeEvents: 0,
			cognitiveEvents: 1,
			retrievalEvents: 1,
			decisionEvents: 0,
			retrievedFactCount: 1,
			citedFactCount: 0,
			ignoredFactCount: 0,
			runtimeBackends: [],
			hasRetrievalDecisionJoin: false,
			latestRuntimeAt: null,
			latestCognitiveAt: review.windowStart,
			latestRetrievalAt: review.windowStart,
			latestDecisionAt: null,
			cloudflare: {
				sampled: false,
				traceId: null,
				spanCount: 0,
				serviceNames: [],
				durationMs: null,
				errorCount: 0,
				traceStartAt: null,
				traceEndAt: null,
			},
			cognition: {
				summary: "Retrieved inventory facts",
				retrievedFactIds: ["00000000-0000-4000-8000-000000000001"],
				citedFactIds: [],
				ignoredFactIds: [],
				decisionIds: [],
				latestDecision: null,
				retrieval: {
					topK: null,
					returnedCount: 1,
					vectorEnabled: null,
					vectorMs: null,
					hydrateFactsMs: null,
				},
				graph: {
					status: "not_applicable",
					projectedDecisionIds: [],
					warnings: [],
				},
				warnings: [],
			},
			warnings: [],
		},
		securityPosture: {
			disposition: "executed",
			executedEvents: 1,
			deniedEvents: 0,
			denialReasons: [],
			mcpMethods: [],
			riskTiers: [],
			unknownRiskEvents: 0,
		},
		evidence: {
			auditEventCount: 1,
			payloadsConfigured: false,
			source: "audit_events",
		},
	});

	const html = renderToStaticMarkup(
		<HumanActivityReviewSection review={review} />,
	);

	expect(html).toContain("1/1 episodes linked");
	expect(html).toContain("1/1 fresh");
	expect(html).toContain('title="user:person-1">Review requester');
	expect(html).toContain('title="tedi:agent-1">Review agent');
	expect(html).toContain("memory and decision records");
	expect(html).toContain("Retrieved facts: 1 (00000000...0001)");
});
