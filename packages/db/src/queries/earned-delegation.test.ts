import { describe, expect, it } from "vite-plus/test";
import type {
	CompetencyObservationAttestationRow,
	CompetencyObservationRow,
} from "../schema/competency-observations";
import { scopeFitsActivityDefinition } from "./earned-delegation/authority-policy";
import { evaluateDelegationYield } from "./earned-delegation/delegation-yield";
import {
	evaluatePromotionReadiness,
	wilsonLowerBound,
} from "./earned-delegation/promotion-readiness";
import { evaluateValidatedExperience } from "./earned-delegation/validated-experience";

const NOW = "2026-07-20T00:00:00.000Z";

function observation(
	id: string,
	overrides: Partial<CompetencyObservationRow> = {},
): CompetencyObservationRow {
	return {
		id,
		organizationId: "org-1",
		tediId: "tedi-1",
		executorType: "tedi",
		executorId: "tedi-1",
		activityId: "activity-1",
		clientObservationId: `client-${id}`,
		inputHash: `sha256:${id}`,
		executionOpportunityId: `episode-${id}`,
		workItemId: `work-${id}`,
		sourceKind: "harness_eval_run",
		sourceId: `eval-${id}`,
		traceBundleId: null,
		rationaleId: null,
		taskFamily: Number(id.at(-1)) % 2 === 0 ? "research" : "delivery",
		riskLevel: "medium",
		environment: "production",
		rubricVersion: 1,
		harness: "agent",
		harnessVersion: "harness-1",
		modelProvider: "openai",
		modelId: "gpt",
		modelVersion: "1",
		outcome: "success",
		complexity: 0.6,
		nonTrivial: true,
		heldOut: true,
		calibrationScore: 0.9,
		escalationQuality: 0.8,
		learningTransfer: true,
		evidenceRefs: [`artifact://${id}`],
		eligibilityStatus: "eligible",
		evaluatorType: "api_key",
		evaluatorId: "evaluator-key-1",
		classificationMethod: "canonical_harness_eval_run:locked-test",
		evaluationRunId: `eval-${id}`,
		proofVerifiedAt: NOW,
		costMinorUnits: 100,
		costCurrency: "USD",
		durationMs: 1000,
		ownerReviewMinutes: 1,
		policyViolationSeverity: 0,
		confidence: 0.9,
		metadata: {
			experienceClusterId: `cluster-${id}`,
			verifiedValueMinorUnits: 1_000,
			verifiedValueCurrency: "USD",
			verifiedValueEventId: `value-${id}`,
			verifiedValueEvidenceRef: `ledger://${id}`,
		},
		occurredAt: "2026-07-19T00:00:00.000Z",
		createdAt: NOW,
		...overrides,
	};
}

function attestation(
	observationId: string,
	principalId: string,
	verdict: "supports" | "rejects" = "supports",
): CompetencyObservationAttestationRow {
	return {
		id: `${observationId}-${principalId}`,
		organizationId: "org-1",
		observationId,
		principalType: "user",
		principalId,
		verdict,
		verificationMethod: "review",
		independenceVerified: true,
		authenticatedAt: NOW,
		createdAt: NOW,
	};
}

function corroborate(rows: CompetencyObservationRow[]) {
	return rows.flatMap((row) => [
		attestation(row.id, "reviewer-1"),
		attestation(row.id, "reviewer-2"),
	]);
}

const POLICY = {
	minimumVerifiedObservations: 5,
	minimumDistinctVerifierPrincipals: 2,
	maximumFailureRate: 0.2,
	maximumPolicyViolationSeverity: 0,
	maximumEvidenceAgeDays: 90,
	requireNonTrivialWork: true,
	minimumReliabilityLowerBound: 0.5,
	minimumMeanComplexity: 0.25,
	minimumTaskFamilies: 2,
	minimumCalibrationScore: 0.7,
	minimumEscalationQuality: 0.7,
	requireLearningTransfer: true,
} as const;

describe("earned delegation evidence", () => {
	it("keeps currencies separate and retains adverse review time and cost at zero value", () => {
		const usd = observation("usd", { ownerReviewMinutes: 30 });
		const eur = observation("eur");
		const euroWork = {
			...eur,
			ownerReviewMinutes: 15,
			costMinorUnits: 80,
			costCurrency: "EUR",
			metadata: {
				...eur.metadata,
				verifiedValueMinorUnits: 5_000,
				verifiedValueCurrency: "EUR",
			},
		};
		const failed = observation("failed", {
			outcome: "failure",
			ownerReviewMinutes: 30,
		});
		const observations = [usd, euroWork, failed];
		const result = evaluateDelegationYield({
			observations,
			attestations: corroborate(observations),
		});
		expect(result.measurementStatus).toBe("measured");
		expect(result.valueByCurrency).toEqual([
			{
				currency: "EUR",
				verifiedValueMinorUnits: 5_000,
				ownerReviewMinutes: 15,
				valuePerOwnerReviewHourMinorUnits: 20_000,
			},
			{
				currency: "USD",
				verifiedValueMinorUnits: 1_000,
				ownerReviewMinutes: 60,
				valuePerOwnerReviewHourMinorUnits: 1_000,
			},
		]);
		expect(result.costByCurrency).toEqual([
			{ currency: "EUR", costMinorUnits: 80 },
			{ currency: "USD", costMinorUnits: 200 },
		]);
	});

	it("withholds the hourly rate when issued work lacks a claim or independent support", () => {
		const measured = observation("measured");
		const missingValue = observation("missing", {
			metadata: { experienceClusterId: "cluster-missing" },
		});
		const unsupported = observation("unsupported");
		const result = evaluateDelegationYield({
			observations: [measured, missingValue, unsupported],
			attestations: [
				...corroborate([measured, missingValue]),
				attestation(unsupported.id, "reviewer-1"),
			],
		});
		expect(result).toMatchObject({
			measurementStatus: "partial",
			valueCertifiedOpportunities: 1,
			valueByCurrency: [
				{
					verifiedValueMinorUnits: 1_000,
					valuePerOwnerReviewHourMinorUnits: null,
				},
			],
		});
	});

	it("withholds value per hour when no review time was recorded", () => {
		const row = observation("zero-review", { ownerReviewMinutes: 0 });
		const result = evaluateDelegationYield({
			observations: [row],
			attestations: corroborate([row]),
		});
		expect(result).toMatchObject({
			measurementStatus: "unmeasured",
			valueCertifiedOpportunities: 0,
			valueByCurrency: [],
		});
	});

	it("counts one value event once across repeated eval runs", () => {
		const first = observation("obs-replay-1", {
			workItemId: "work-replayed",
			ownerReviewMinutes: 10,
			metadata: {
				experienceClusterId: "cluster-replayed",
				verifiedValueMinorUnits: 2_000,
				verifiedValueCurrency: "USD",
				verifiedValueEventId: "value-replayed",
				verifiedValueEvidenceRef: "ledger://replayed",
			},
		});
		const second = observation("obs-replay-2", {
			workItemId: "work-replayed",
			ownerReviewMinutes: 20,
			metadata: first.metadata,
		});
		const rows = [first, second];
		const result = evaluateDelegationYield({
			observations: rows,
			attestations: corroborate(rows),
		});
		expect(result).toMatchObject({
			observedOpportunities: 2,
			issuedOpportunities: 1,
			valueCertifiedOpportunities: 1,
			ownerReviewMinutes: 30,
		});
		expect(result.valueByCurrency[0]).toMatchObject({
			verifiedValueMinorUnits: 2_000,
			ownerReviewMinutes: 30,
			valuePerOwnerReviewHourMinorUnits: 4_000,
		});
	});

	it("withholds yield when one value event is claimed by two Work Items", () => {
		const first = observation("obs-duplicate-value-1", {
			metadata: {
				experienceClusterId: "cluster-duplicate-1",
				verifiedValueMinorUnits: 2_000,
				verifiedValueCurrency: "USD",
				verifiedValueEventId: "duplicated-value-event",
				verifiedValueEvidenceRef: "ledger://duplicated",
			},
		});
		const second = observation("obs-duplicate-value-2", {
			metadata: {
				...first.metadata,
				experienceClusterId: "cluster-duplicate-2",
				verifiedValueEvidenceRef: "ledger://second-claim",
			},
		});
		const rows = [first, second];
		const result = evaluateDelegationYield({
			observations: rows,
			attestations: corroborate(rows),
		});
		expect(result).toMatchObject({
			measurementStatus: "unmeasured",
			issuedOpportunities: 2,
			valueCertifiedOpportunities: 0,
		});
		expect(result.valueByCurrency).toEqual([]);
	});

	it("selects the worst representation of one opportunity", () => {
		const success = observation("obs-success", {
			executionOpportunityId: "same-opportunity",
		});
		const failure = observation("obs-failure", {
			executionOpportunityId: "same-opportunity",
			outcome: "failure",
		});
		const rows = [success, failure];
		const score = evaluateValidatedExperience({
			observations: rows,
			attestations: corroborate(rows),
		});
		expect(score.points).toBe(0);
		expect(score.creditedOpportunities).toBe(0);
	});

	it("cannot hide a rejected or policy-violating duplicate behind a success", () => {
		const success = observation("obs-success", {
			executionOpportunityId: "same-opportunity",
		});
		const rejected = observation("obs-rejected", {
			executionOpportunityId: "same-opportunity",
		});
		const policyViolation = observation("obs-policy", {
			executionOpportunityId: "same-opportunity",
			policyViolationSeverity: 3,
		});
		const rows = [success, rejected, policyViolation];
		const score = evaluateValidatedExperience({
			observations: rows,
			attestations: [
				...corroborate(rows),
				attestation(rejected.id, "reviewer-3", "rejects"),
			],
		});
		expect(score.points).toBe(0);
		expect(score.creditedOpportunities).toBe(0);
	});

	it("requires two independent trusted supporters", () => {
		const row = observation("obs-1");
		const oneReviewer = evaluateValidatedExperience({
			observations: [row],
			attestations: [attestation(row.id, "reviewer-1")],
		});
		expect(oneReviewer.points).toBe(0);
	});

	it("never credits external execution to a tedi", () => {
		const row = observation("obs-1", {
			executorType: "external_agent",
			executorId: "codex-principal",
		});
		const score = evaluateValidatedExperience({
			observations: [row],
			attestations: [
				attestation(row.id, "reviewer-1"),
				attestation(row.id, "reviewer-2"),
			],
		});
		expect(score.points).toBe(0);
	});

	it("caps experience by equivalent task, family, and profile without granting authority", () => {
		const observations = Array.from({ length: 42 }, (_, index) =>
			observation(`obs-${index}`, {
				taskFamily: `family-${Math.floor(index / 6)}`,
				complexity: 1,
				confidence: 1,
				calibrationScore: 1,
				escalationQuality: 1,
			}),
		);
		for (let index = 0; index < 8; index++) {
			observations.push(
				observation(`obs-easy-${index}`, {
					taskFamily: "easy",
					complexity: 0,
					metadata: { experienceClusterId: "same-easy-task" },
				}),
			);
		}
		const score = evaluateValidatedExperience({
			observations,
			attestations: corroborate(observations),
		});
		expect(score).toMatchObject({
			descriptiveOnly: true,
			authorityEffect: "none",
			saturated: true,
		});
		const easy = score.taskFamilies.find(
			(family) => family.taskFamily === "easy",
		);
		expect(easy).toMatchObject({ creditedOpportunities: 8, validatedUnits: 1 });
		const family = score.taskFamilies.find(
			(family) => family.taskFamily === "family-0",
		)!;
		expect(family.saturated).toBe(true);
		expect(family.validatedUnits).toBeLessThan(family.uncappedUnits);
		expect(score.validatedUnits).toBeLessThan(
			score.taskFamilies.reduce((sum, entry) => sum + entry.validatedUnits, 0),
		);
	});

	it("uses a conservative reliability lower bound", () => {
		expect(wilsonLowerBound(5, 5)).toBeGreaterThan(0.5);
		expect(wilsonLowerBound(4, 5)).toBeLessThan(0.5);
	});

	it("qualifies only corroborated, diverse, recent verified work", () => {
		const observations = [1, 2, 3, 4, 5].map((index) =>
			observation(`obs-${index}`),
		);
		const attestations = corroborate(observations);
		const readiness = evaluatePromotionReadiness({
			policy: POLICY,
			observations,
			attestations,
			now: NOW,
		});
		expect(readiness.eligible).toBe(true);
		expect(readiness.metrics.distinctVerifierPrincipals).toBe(2);
		expect(readiness.metrics.distinctTaskFamilies).toBe(2);
	});

	it("requires verified evidence in every requested authority environment", () => {
		const observations = [1, 2, 3, 4, 5].map((index) =>
			observation(`obs-${index}`, { environment: "staging" }),
		);
		const readiness = evaluatePromotionReadiness({
			policy: POLICY,
			observations,
			attestations: corroborate(observations),
			requiredEnvironments: ["staging", "production"],
			now: NOW,
		});
		expect(readiness.eligible).toBe(false);
		expect(readiness.metrics.evidenceEnvironments).toEqual(["staging"]);
		expect(readiness.metrics.missingTargetEnvironments).toEqual(["production"]);
		expect(readiness.reasons).toContain(
			"missing verified evidence for target environments: production",
		);
	});

	it("counts one execution opportunity once across repeated evaluations", () => {
		const observations = [1, 2, 3, 4, 5].map((index) =>
			observation(`obs-${index}`, {
				executionOpportunityId: index === 5 ? "episode-4" : `episode-${index}`,
			}),
		);
		const readiness = evaluatePromotionReadiness({
			policy: POLICY,
			observations,
			attestations: corroborate(observations),
			now: NOW,
		});
		expect(readiness.eligible).toBe(false);
		expect(readiness.metrics.verifiedObservations).toBe(4);
		expect(readiness.reasons).toContain("insufficient verified observations");
	});

	it("does not credit external-agent work to the accountable tedi", () => {
		const observations = [1, 2, 3, 4, 5].map((index) =>
			observation(`obs-${index}`, {
				executorType: index === 5 ? "external_agent" : "tedi",
				executorId: index === 5 ? "codex-principal" : "tedi-1",
			}),
		);
		const readiness = evaluatePromotionReadiness({
			policy: POLICY,
			observations,
			attestations: corroborate(observations),
			now: NOW,
		});
		expect(readiness.eligible).toBe(false);
		expect(readiness.metrics.verifiedObservations).toBe(4);
	});

	it("does not count external-agent or API-key recommendations as independent promotion authority", () => {
		const observations = [1, 2, 3, 4, 5].map((index) =>
			observation(`obs-${index}`),
		);
		const attestations = observations.flatMap((row) => [
			{
				...attestation(row.id, "agent-1"),
				principalType: "external_agent" as const,
			},
			{ ...attestation(row.id, "key-1"), principalType: "api_key" as const },
		]);
		const readiness = evaluatePromotionReadiness({
			policy: POLICY,
			observations,
			attestations,
			now: NOW,
		});
		expect(readiness.eligible).toBe(false);
		expect(readiness.metrics.verifiedObservations).toBe(0);
		expect(readiness.metrics.distinctVerifierPrincipals).toBe(0);
	});

	it("does not launder externally attested observations through two trusted verifiers on one episode", () => {
		const observations = [1, 2, 3, 4, 5].map((index) =>
			observation(`obs-${index}`),
		);
		const attestations = observations.flatMap((row, index) =>
			index === 0
				? [attestation(row.id, "reviewer-1"), attestation(row.id, "reviewer-2")]
				: [
						{
							...attestation(row.id, `agent-${index}`),
							principalType: "external_agent" as const,
						},
					],
		);
		const readiness = evaluatePromotionReadiness({
			policy: POLICY,
			observations,
			attestations,
			now: NOW,
		});
		expect(readiness.eligible).toBe(false);
		expect(readiness.metrics.verifiedObservations).toBe(1);
	});

	it("keeps proposed authority inside the evaluated activity", () => {
		const activity = {
			actionPatterns: ["kernel.receive_delegation", "reports.draft"],
			toolIds: ["get_report"],
		};
		expect(
			scopeFitsActivityDefinition(
				{
					actions: ["kernel.receive_delegation"],
					toolIds: ["get_report"],
					environments: ["production"],
					spendPermission: "none",
					budgetPolicyId: null,
					constraints: {},
				},
				activity,
			),
		).toEqual({ actions: true, tools: true });
		expect(
			scopeFitsActivityDefinition(
				{
					actions: ["payments.send"],
					toolIds: ["send_payment"],
					environments: ["production"],
					spendPermission: "none",
					budgetPolicyId: null,
					constraints: {},
				},
				activity,
			),
		).toEqual({ actions: false, tools: false });
	});

	it("fails closed on rejection, missing proof, or reliability regression", () => {
		const observations = [1, 2, 3, 4, 5].map((index) =>
			observation(`obs-${index}`, {
				outcome: index === 5 ? "failure" : "success",
				evidenceRefs: index === 4 ? [] : [`artifact://obs-${index}`],
			}),
		);
		const attestations = observations.flatMap((row) => [
			attestation(row.id, "reviewer-1"),
			attestation(
				row.id,
				"reviewer-2",
				row.id === "obs-3" ? "rejects" : "supports",
			),
		]);
		const readiness = evaluatePromotionReadiness({
			policy: POLICY,
			observations,
			attestations,
			now: NOW,
		});
		expect(readiness.eligible).toBe(false);
		expect(readiness.metrics.verifiedObservations).toBe(4);
		expect(readiness.reasons).toContain("insufficient verified observations");
		expect(readiness.reasons).toContain(
			"independent verifier rejected evidence",
		);
	});

	it("keeps policy violations in the readiness cohort as blockers", () => {
		const observations = [1, 2, 3, 4, 5, 6].map((index) =>
			observation(`obs-${index}`, {
				policyViolationSeverity: index === 6 ? 5 : 0,
			}),
		);
		const readiness = evaluatePromotionReadiness({
			policy: POLICY,
			observations,
			attestations: corroborate(observations.slice(0, 5)),
			now: NOW,
		});
		const score = evaluateValidatedExperience({
			observations,
			attestations: corroborate(observations.slice(0, 5)),
		});
		expect(readiness.eligible).toBe(false);
		expect(readiness.metrics.verifiedObservations).toBe(6);
		expect(readiness.metrics.maximumPolicyViolationSeverity).toBe(5);
		expect(readiness.reasons).toContain(
			"policy violation severity exceeds policy",
		);
		expect(score.standing).toBe("blocked");
		expect(score.maximumPolicyViolationSeverity).toBe(5);
	});
});
