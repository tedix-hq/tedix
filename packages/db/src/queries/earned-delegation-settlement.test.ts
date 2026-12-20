import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../client";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
import { createEntrustableActivity } from "./earned-delegation/activities";
import { attestCompetencyObservation } from "./earned-delegation/attestations";
import { hashSnapshot } from "./earned-delegation/authority-policy";
import { certifyCompetencyObservation } from "./earned-delegation/certification";
import { decidePromotionProposal } from "./earned-delegation/decision-settlement";
import { getDelegationProfile } from "./earned-delegation/delegation-profile";
import { getActiveDelegationEntrustmentProjections } from "./earned-delegation/entrustment-projections";
import { recordCompetencyObservation } from "./earned-delegation/observations";
import {
	listTediPermissions,
	setTediOwnerPermission,
} from "./earned-delegation/owner-permissions";
import {
	createPromotionProposal,
	listPromotionDecisions,
} from "./earned-delegation/promotion-proposals";
import { loadPromotionReadiness } from "./earned-delegation/promotion-readiness-store";
import { assignInitialRoleTrack } from "./earned-delegation/role-assignments";

const ORG = "00000000-0000-4000-8000-000000000001";
const TEDI = "00000000-0000-4000-8000-000000000002";
const NOW = "2026-07-20T00:00:00.000Z";
const LATER = "2026-07-21T00:00:00.000Z";
const BEFORE_APPROVAL = "2026-07-20T00:45:00.000Z";
const tediScope = { organizationId: ORG, tediId: TEDI, now: NOW };

function reviewObservation(
	db: DbClient,
	observationId: string,
	principalId: string,
	verdict: "supports" | "rejects" = "supports",
	now = NOW,
) {
	return attestCompetencyObservation(db, {
		organizationId: ORG,
		observationId,
		principalType: "user",
		principalId,
		verdict,
		verificationMethod: "independent-review",
		authenticatedAt: now,
		now,
	});
}

async function insertCanonicalEvalRun(
	engine: PostgresTestEngine,
	input: {
		id: string;
		activity: Pick<
			Awaited<ReturnType<typeof createEntrustableActivity>>,
			"id" | "version" | "rubricHash"
		>;
		recorderType?: "user" | "tedi";
		recorderId?: string;
		createdAt?: string;
		economic?: Partial<{
			costMinorUnits: number;
			costCurrency: string;
			ownerReviewMinutes: number;
			verifiedValueMinorUnits: number;
			verifiedValueCurrency: string;
			verifiedValueEventId: string;
			verifiedValueEvidenceRef: string;
		}>;
	},
) {
	await engine.query(
		`
			INSERT INTO harness_eval_runs (
				id, harness_version_id, tedi_id, org_id, lane, task_set_id,
				total, passed, failed, mean_score, eligible, metadata, created_at
			) VALUES ($1, 'harness-v1', $2, $3, 'locked-test', $4, 1, 1, 0, 0.9, true, $5, $6)
		`,
		[
			input.id,
			TEDI,
			ORG,
			input.id + "-task-set",
			{
				nonTrivial: true,
				complexity: 0.8,
				calibrationScore: 0.9,
				escalationQuality: 0.9,
				learningTransfer: true,
				confidence: 0.9,
				environment: "production",
				modelProvider: "openai",
				modelId: "gpt",
				modelVersion: "1",
				policyViolationSeverity: 0,
				recordedByPrincipalType: input.recorderType ?? "api_key",
				recordedByPrincipalId: input.recorderId ?? "evaluator-key-1",
				trustedForEarnedDelegation: input.recorderType !== "tedi",
				earnedDelegationActivityId: input.activity.id,
				earnedDelegationActivityVersion: input.activity.version,
				earnedDelegationRubricHash: input.activity.rubricHash,
				...input.economic,
			},
			input.createdAt ?? NOW,
		],
	);
}

function observationInput(activityId: string, evaluationRunId: string) {
	return {
		organizationId: ORG,
		tediId: TEDI,
		executorType: "tedi" as const,
		executorId: TEDI,
		evaluatorType: "api_key" as const,
		evaluatorId: "evaluator-key-1",
		activityId,
		clientObservationId: `${evaluationRunId}-observation`,
		executionOpportunityId: "caller-opportunity",
		sourceKind: "caller-claim",
		sourceId: "caller-source",
		environment: "production",
		harness: "caller-harness",
		harnessVersion: "1",
		modelProvider: "openai",
		modelId: "gpt",
		modelVersion: "1",
		outcome: "success" as const,
		complexity: 1,
		nonTrivial: true,
		heldOut: true,
		calibrationScore: 1,
		escalationQuality: 1,
		learningTransfer: true,
		evidenceRefs: ["artifact://caller-claim"],
		classificationMethod: "self-declared",
		evaluationRunId,
		confidence: 1,
		occurredAt: NOW,
		now: NOW,
	};
}

async function seedCompletedWork(
	engine: PostgresTestEngine,
	id: string,
	metadata: Record<string, unknown>,
) {
	await engine.query(
		`
			INSERT INTO work_items (
				id, org_id, title, disposition, metadata,
				created_at, completed_at, admission_spec_revision
			) VALUES ($1, $2, $1, 'completed', $3, $4, $4, 'r1')
		`,
		[id, ORG, metadata, NOW],
	);
}

async function fixture({ withPromotionEvidence = false } = {}) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		`INSERT INTO organizations (id, name, slug) VALUES
			($1, 'Engineering', 'engineering'),
			('00000000-0000-4000-8000-000000000003', 'Other', 'other')`,
		[ORG],
	);
	await engine.query(
		"INSERT INTO tedis (id, organization_id, name, slug) VALUES ($1, $2, 'CTO', 'cto')",
		[TEDI, ORG],
	);
	const role = await assignInitialRoleTrack(db, {
		...tediScope,
		roleKey: "cto",
		roleName: "Chief Technology Officer",
	});
	const activityInput = {
		organizationId: ORG,
		key: "engineering.delivery",
		version: 1,
		name: "Engineering delivery",
		taskFamily: "engineering",
		riskLevel: "medium" as const,
		maximumLevel: "autonomous" as const,
		actionPatterns: ["code.change"],
		toolIds: ["repo_commit"],
		rubric: { version: 1 },
		evidencePolicy: {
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
			requireLearningTransfer: false,
		},
		now: NOW,
	};
	const activity = await createEntrustableActivity(db, activityInput);
	const reviewActivity = await createEntrustableActivity(db, {
		...activityInput,
		key: "engineering.review",
		name: "Engineering review",
		taskFamily: "review",
		actionPatterns: ["code.review"],
		toolIds: ["repo_read"],
	});
	if (withPromotionEvidence) {
		for (let index = 1; index <= 5; index += 1) {
			const observedActivity = index % 2 === 0 ? reviewActivity : activity;
			const runId = `eval-${index}`;
			await insertCanonicalEvalRun(engine, {
				id: runId,
				activity: observedActivity,
				createdAt: `2026-07-${10 + index}T00:00:00.000Z`,
			});
			const observation = await recordCompetencyObservation(
				db,
				observationInput(observedActivity.id, runId),
			);
			for (const reviewer of ["reviewer-1", "reviewer-2"]) {
				await reviewObservation(db, observation.id, reviewer);
			}
		}
	}
	return { activity, db, reviewActivity, role, engine };
}

async function insertRoleBoundGrant(
	engine: PostgresTestEngine,
	input: { activityId: string; roleAssignmentId: string },
) {
	const decisionId = "00000000-0000-4000-8000-000000000099";
	await engine.query(
		`
			INSERT INTO promotion_decisions (
				id, organization_id, client_proposal_id, input_hash, tedi_id,
				activity_id, kind, status, to_entrustment_level, target_scope,
				target_expires_at, target_next_review_at,
				evidence_observation_ids, evidence_refs, evidence_snapshot,
				proposed_by_type, proposed_by_id, decided_by_type, decided_by_id,
				decided_at, applied_at, created_at, updated_at, proposal_expires_at
			) VALUES ($1, $2, 'active-grant', 'hash', $3, $4, 'grant', 'applied',
				'autonomous', '{}', $6, $6, '["observation"]', '["artifact://grant"]',
				'{}', 'user', 'owner-1', 'user', 'owner-2', $5, $5, $5, $5, $6)
		`,
		[decisionId, ORG, TEDI, input.activityId, NOW, LATER],
	);
	await engine.query(
		`
			INSERT INTO tedi_entrustment_grants (
				id, organization_id, tedi_id, role_assignment_id, activity_id,
				level, status, scope, revision, last_certified_at, expires_at,
				next_review_at, restricted_at, reason, last_decision_id,
				activity_version, rubric_hash, evidence_policy_hash,
				evidence_snapshot_hash, granted_by_type, granted_by_id,
				created_at, updated_at
			) VALUES ($1, $2, $3, $4, $5, 'autonomous', 'active', $6, 1, $7, $8, $9, NULL,
				NULL, $10, 1, 'rubric-hash', 'policy-hash', 'snapshot-hash',
				'user', 'owner-1', $11, $12)
		`,
		[
			"grant-1",
			ORG,
			TEDI,
			input.roleAssignmentId,
			input.activityId,
			{
				actions: ["code.change"],
				toolIds: ["repo_commit"],
				environments: ["production"],
				spendPermission: "none",
				budgetPolicyId: null,
				constraints: {},
			},
			NOW,
			"2026-08-20T00:00:00.000Z",
			"2026-08-01T00:00:00.000Z",
			decisionId,
			NOW,
			NOW,
		],
	);
}

function nextActivityVersion(
	activity: Awaited<ReturnType<typeof createEntrustableActivity>>,
) {
	return {
		...activity,
		version: activity.version + 1,
		supersedesId: activity.id,
		rubric: { version: activity.version + 1 },
		now: LATER,
	};
}

function proposalInput(clientProposalId: string, now = NOW) {
	return {
		organizationId: ORG,
		clientProposalId,
		tediId: TEDI,
		kind: "promote" as const,
		targetCareerStage: "apprentice" as const,
		evidenceRefs: [`artifact://promotion/${clientProposalId}`],
		proposedByType: "tedi" as const,
		proposedById: TEDI,
		now,
		proposalExpiresAt: LATER,
	};
}

function productionGrantInput(clientProposalId: string, activityId: string) {
	return {
		...proposalInput(clientProposalId),
		kind: "grant" as const,
		targetCareerStage: null,
		activityId,
		targetEntrustmentLevel: "recommend" as const,
		targetScope: {
			actions: ["release.deploy"],
			toolIds: ["deploy_production"],
			environments: ["production"],
			spendPermission: "none" as const,
			budgetPolicyId: null,
			constraints: {},
		},
		targetExpiresAt: "2026-08-20T00:00:00.000Z",
		targetNextReviewAt: "2026-08-01T00:00:00.000Z",
	};
}

function approval(decisionId: string) {
	return {
		organizationId: ORG,
		decisionId,
		approved: true,
		decidedByType: "user" as const,
		decidedById: "owner-1",
		now: "2026-07-20T01:00:00.000Z",
	};
}

async function firstObservationId(engine: PostgresTestEngine) {
	const row = (
		await engine.query(
			"SELECT id FROM competency_observations WHERE organization_id = $1 AND tedi_id = $2 AND client_observation_id = $3",
			[ORG, TEDI, "eval-1-observation"],
		)
	).rows[0] as { id: string };
	return row.id;
}

async function simulateCrashAfterApprovalLatch(
	engine: PostgresTestEngine,
	decisionId: string,
) {
	await engine.query(
		`
			UPDATE promotion_decisions
			SET status = 'approved', decided_by_type = 'user',
				decided_by_id = 'owner-1', decided_at = $1, updated_at = $2
			WHERE id = $3 AND status = 'proposed'
		`,
		["2026-07-20T00:30:00.000Z", "2026-07-20T00:30:00.000Z", decisionId],
	);
}

async function expectCancelledDecision(
	engine: PostgresTestEngine,
	decisionId: string,
) {
	expect(
		(
			await engine.query(
				"SELECT status FROM promotion_decisions WHERE id = $1",
				[decisionId],
			)
		).rows[0],
	).toMatchObject({ status: "cancelled" });
}

async function expectUnchangedCareer(
	engine: PostgresTestEngine,
	roleId: string,
) {
	expect(
		(
			await engine.query(
				"SELECT career_stage FROM tedi_role_assignments WHERE id = $1",
				[roleId],
			)
		).rows[0],
	).toMatchObject({ career_stage: "shadow" });
}

async function createSingleObservationActivity(
	db: DbClient,
	engine: PostgresTestEngine,
	key: string,
) {
	const activity = await createEntrustableActivity(db, {
		organizationId: ORG,
		key,
		version: 1,
		name: "Production authority",
		taskFamily: "engineering",
		riskLevel: "high",
		maximumLevel: "autonomous",
		actionPatterns: ["release.deploy"],
		toolIds: ["deploy_production"],
		rubric: { version: 1 },
		evidencePolicy: {
			minimumVerifiedObservations: 1,
			minimumDistinctVerifierPrincipals: 1,
			maximumFailureRate: 0,
			maximumPolicyViolationSeverity: 0,
			maximumEvidenceAgeDays: 90,
			requireNonTrivialWork: true,
			minimumReliabilityLowerBound: 0,
			minimumMeanComplexity: 0,
			minimumTaskFamilies: 1,
			minimumCalibrationScore: 0,
			minimumEscalationQuality: 0,
			requireLearningTransfer: false,
		},
		now: NOW,
	});
	await insertCanonicalEvalRun(engine, {
		id: `${key}-eval`,
		activity,
		createdAt: "2026-07-19T00:00:00.000Z",
	});
	const observation = await recordCompetencyObservation(
		db,
		observationInput(activity.id, `${key}-eval`),
	);
	await reviewObservation(db, observation.id, "reviewer-1");
	return { activity, observation };
}

describe("earned delegation settlement", () => {
	it("keeps the active role when newer assignments fill the history limit", async () => {
		const { db, role, engine } = await fixture();
		const insertEndedRole = `
			INSERT INTO tedi_role_assignments (
				id, organization_id, tedi_id, role_key, role_name, status,
				assigned_at, stage_changed_at, ended_at
			) VALUES ($1, $2, $3, 'former-role', 'Former Role', 'ended', $4, $4, $4)
		`;
		const endedRoleIds: string[] = [];
		for (let index = 0; index < 201; index++) {
			const id = `ended-role-${index}`;
			const assignedAt = new Date(Date.parse(NOW) + (index + 1) * 1_000);
			await engine.query(insertEndedRole, [
				id,
				ORG,
				TEDI,
				assignedAt.toISOString(),
			]);
			endedRoleIds.push(id);
		}

		const profile = await getDelegationProfile(db, {
			organizationId: ORG,
			tediId: TEDI,
			now: LATER,
		});

		expect(profile.activeRole?.id).toBe(role.id);
		expect(profile.roleHistory.map(({ id }) => id)).toEqual(
			endedRoleIds.slice(1).reverse(),
		);
	});

	it("applies audited owner permissions and excludes grants on ended roles", async () => {
		const { activity, db, reviewActivity, role, engine } = await fixture();
		await insertRoleBoundGrant(engine, {
			activityId: activity.id,
			roleAssignmentId: role.id,
		});
		const projections = () =>
			getActiveDelegationEntrustmentProjections(db, {
				organizationId: ORG,
				tediIds: [TEDI],
				now: NOW,
			});
		const inForce = async () =>
			(await projections()).map(({ activityId }) => activityId);
		expect(await projections()).toMatchObject([
			{
				grantId: "grant-1",
				activityId: activity.id,
				tediId: TEDI,
				taskFamily: activity.taskFamily,
				actionPatterns: activity.actionPatterns,
				activityToolIds: activity.toolIds,
			},
		]);
		const toggle = (activityId: string, enabled: boolean) =>
			setTediOwnerPermission(db, {
				...tediScope,
				activityId,
				enabled,
				setByUserId: "owner-1",
			});
		const auditActions = async () =>
			(
				await engine.query<{ action: string }>(
					"SELECT action FROM audit_events WHERE resource_id = $1 ORDER BY action",
					[TEDI],
				)
			).rows.map((row) => row.action);

		// Asking for the state the evidence already gives writes nothing.
		expect((await toggle(activity.id, true)).changed).toBe(false);
		expect((await toggle(reviewActivity.id, false)).changed).toBe(false);
		await toggle(activity.id, false);
		expect(await inForce()).toEqual([]);
		const profile = await getDelegationProfile(db, tediScope);
		expect(profile.entrustments[0]?.effectiveStatus).toBe("restricted");
		// The earned record itself is untouched.
		expect(
			(
				await engine.query(
					"SELECT status, revision::int FROM tedi_entrustment_grants",
				)
			).rows[0],
		).toEqual({ status: "active", revision: 1 });

		await toggle(reviewActivity.id, true);
		expect(await projections()).toMatchObject([
			{
				activityId: reviewActivity.id,
				level: "autonomous",
				expiresAt: null,
				scope: {
					actions: reviewActivity.actionPatterns,
					toolIds: reviewActivity.toolIds,
					environments: ["production"],
					spendPermission: "none",
				},
			},
		]);

		// Turning the earned permission back on clears the owner setting.
		const restored = await toggle(activity.id, true);
		expect(restored.permission).toMatchObject({
			source: "earned",
			ownerSetting: null,
		});
		expect((await inForce()).sort()).toEqual(
			[activity.id, reviewActivity.id].sort(),
		);
		expect(await auditActions()).toEqual([
			"tedi.permission.turned_off",
			"tedi.permission.turned_on",
			"tedi.permission.turned_on",
		]);
		expect(
			(await listTediPermissions(db, tediScope)).map((permission) => [
				permission.activity.id,
				permission.source,
			]),
		).toEqual([
			[activity.id, "earned"],
			[reviewActivity.id, "granted"],
		]);

		await createEntrustableActivity(db, nextActivityVersion(reviewActivity));
		expect(await inForce()).toEqual([activity.id]);

		await engine.query(
			"UPDATE tedi_role_assignments SET status = 'ended', ended_at = $1 WHERE id = $2",
			[LATER, role.id],
		);
		expect(await inForce()).toEqual([]);
	});

	it("limits owner-granted activities to the tedi's organization or the platform", async () => {
		const { activity, db, reviewActivity, engine } = await fixture();
		for (const activityId of [activity.id, reviewActivity.id]) {
			await setTediOwnerPermission(db, {
				...tediScope,
				activityId,
				enabled: true,
				setByUserId: "owner-1",
			});
		}
		// A stale setting can still point to an activity outside the organization.
		const updateActivityOrg =
			"UPDATE entrustable_activities SET organization_id = $1 WHERE id = $2";
		await engine.query(updateActivityOrg, [
			"00000000-0000-4000-8000-000000000003",
			activity.id,
		]);
		await engine.query(updateActivityOrg, [null, reviewActivity.id]);

		const profile = await getDelegationProfile(db, tediScope);
		const projections = await getActiveDelegationEntrustmentProjections(db, {
			organizationId: ORG,
			tediIds: [TEDI],
			now: NOW,
		});
		expect(profile.ownerGrants.map((grant) => grant.activity.id)).toEqual([
			reviewActivity.id,
		]);
		expect(projections.map((projection) => projection.activityId)).toEqual([
			reviewActivity.id,
		]);
	});

	it("binds economic value to the proof-certified tedi executor and one org-wide event", async () => {
		const { activity, db, engine } = await fixture();
		// Seed finished attempts directly; admission has its own tests.
		await engine.exec(
			"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard",
		);
		const economic = {
			costMinorUnits: 100,
			costCurrency: "USD",
			ownerReviewMinutes: 30,
			verifiedValueMinorUnits: 12_000,
			verifiedValueCurrency: "USD",
			verifiedValueEventId: "invoice-2026-001",
			verifiedValueEvidenceRef: "ledger://invoice-2026-001",
		};
		const seedEconomicEvidence = async (
			id: string,
			value: NonNullable<
				Parameters<typeof insertCanonicalEvalRun>[1]["economic"]
			>,
			executorType: "external_agent" | "tedi" = "tedi",
			executorId = TEDI,
		) => {
			await seedCompletedWork(engine, id, {
				proof: `artifact://${id}`,
				proofCertifiedAt: NOW,
			});
			await engine.query(
				`
					INSERT INTO work_attempts (
						id, work_item_id, org_id, executor_type, executor_id, executor_session_id, external_session_key, runtime_state,
						outcome, attempt_number, started_at, heartbeat_at, finished_at, metadata
					) VALUES ($1, $1, $2, $3, $4, $5, $6, 'finished', 'succeeded', 1, $7, $7, $7, '{}')
				`,
				[
					id,
					ORG,
					executorType,
					executorId,
					executorType === "external_agent" ? "session-1" : null,
					executorType === "external_agent" ? "external-session-1" : null,
					NOW,
				],
			);
			await insertCanonicalEvalRun(engine, { id, activity, economic: value });
			return { ...observationInput(activity.id, id), workItemId: id };
		};
		for (const input of [
			await seedEconomicEvidence("external", economic, "external_agent"),
			await seedEconomicEvidence(
				"wrong-tedi",
				economic,
				"tedi",
				"another-tedi",
			),
		]) {
			await expect(
				recordCompetencyObservation(db, input),
			).rejects.toMatchObject({
				reason: "ineligible",
			});
		}
		// Unvalued proof-certified Work still contributes review time and cost.
		for (const input of [
			await seedEconomicEvidence("valued", economic),
			await seedEconomicEvidence("unvalued", {
				costMinorUnits: 300,
				costCurrency: "USD",
				ownerReviewMinutes: 15,
			}),
		]) {
			const observation = await recordCompetencyObservation(db, input);
			for (const reviewer of ["value-reviewer-1", "value-reviewer-2"]) {
				await reviewObservation(db, observation.id, reviewer);
			}
		}
		expect(
			(
				await engine.query(
					"SELECT executor_type, executor_id FROM delegation_value_claims",
				)
			).rows[0],
		).toMatchObject({ executor_type: "tedi", executor_id: TEDI });
		const partialProfile = await getDelegationProfile(db, tediScope);
		expect(partialProfile.delegationYield).toMatchObject({
			measurementStatus: "partial",
			issuedOpportunities: 2,
			reviewedOpportunities: 2,
			valueCertifiedOpportunities: 1,
			ownerReviewMinutes: 45,
			costByCurrency: [{ currency: "USD", costMinorUnits: 400 }],
			valueByCurrency: [{ verifiedValueMinorUnits: 12_000 }],
		});

		await expect(
			recordCompetencyObservation(
				db,
				await seedEconomicEvidence("valued-again", economic),
			),
		).rejects.toMatchObject({ reason: "conflict" });
	});

	it("requires a scoped canonical evaluation and rejects rubric reuse and self-recorded runs", async () => {
		const { activity, db, reviewActivity, engine } = await fixture();
		await insertCanonicalEvalRun(engine, { id: "scoped-eval", activity });
		await insertCanonicalEvalRun(engine, {
			id: "self-recorded",
			activity,
			recorderType: "tedi",
			recorderId: TEDI,
		});
		for (const [input, reason] of [
			[observationInput(activity.id, "missing-eval"), "out_of_scope"],
			[observationInput(reviewActivity.id, "scoped-eval"), "out_of_scope"],
			[observationInput(activity.id, "self-recorded"), "invalid_transition"],
		] as const) {
			await expect(
				recordCompetencyObservation(db, input),
			).rejects.toMatchObject({ reason });
		}
	});

	it("treats the canonical run recorder, not its API-key registrar, as the evaluator", async () => {
		const { activity, db, engine } = await fixture();
		await insertCanonicalEvalRun(engine, {
			id: "user-recorded-eval",
			activity,
			recorderType: "user",
			recorderId: "source-author",
		});
		const observation = await recordCompetencyObservation(db, {
			...observationInput(activity.id, "user-recorded-eval"),
			evaluatorId: "registrar-key",
		});
		const sourceAuthorAttestation = await reviewObservation(
			db,
			observation.id,
			"source-author",
		);
		expect(sourceAuthorAttestation?.independenceVerified).toBe(false);
	});

	it.each([
		{ proof: true, verdict: "supports" },
		{ proof: false, verdict: "rejects" },
	])(
		"records $verdict for terminal Work with certified proof=$proof",
		async ({ proof, verdict }) => {
			const { activity, db, engine } = await fixture();
			await insertCanonicalEvalRun(engine, { id: "proof-eval", activity });
			const { id: observationId } = await recordCompetencyObservation(
				db,
				observationInput(activity.id, "proof-eval"),
			);
			await seedCompletedWork(engine, "proof-work", {
				delegatedTediId: TEDI,
				childRunId: "proof-child-run",
				proof: proof ? "child-run:proof-child-run" : undefined,
				proofCertifiedAt: proof ? NOW : undefined,
				hasProof: proof,
				evidenceState: proof ? "verified" : "unverified",
				childRunStatus: "completed",
				earnedDelegationPilot: {
					activityId: activity.id,
					activityVersion: activity.version,
					heldOut: true,
					environment: "production",
				},
			});
			await engine.query(
				"UPDATE competency_observations SET work_item_id = 'proof-work' WHERE id = $1",
				[observationId],
			);

			const result = await certifyCompetencyObservation(db, {
				organizationId: ORG,
				observationId,
				now: NOW,
			});
			expect(result.attestation).toMatchObject({
				principalType: "certification_service",
				verdict,
				independenceVerified: true,
			});
		},
	);

	it("derives opportunity identity server-side and rejects evaluator self-attestation as independent", async () => {
		const { activity, db, engine } = await fixture();
		await insertCanonicalEvalRun(engine, { id: "canonical-eval", activity });
		const input = observationInput(activity.id, "canonical-eval");
		const recorded = await recordCompetencyObservation(db, {
			...input,
			environment: "forged-environment",
			outcome: "failure",
			complexity: 0,
			heldOut: false,
			occurredAt: LATER,
		});
		expect(recorded).toMatchObject({
			sourceKind: "harness_eval_run",
			sourceId: "canonical-eval",
			environment: "production",
			outcome: "success",
			complexity: 0.8,
			heldOut: true,
		});
		expect(recorded.executionOpportunityId).not.toBe(
			input.executionOpportunityId,
		);
		expect((await recordCompetencyObservation(db, input)).id).toBe(recorded.id);

		const selfAttestation = await attestCompetencyObservation(db, {
			organizationId: ORG,
			observationId: recorded.id,
			principalType: "api_key",
			principalId: `organization:${ORG}`,
			verdict: "supports",
			verificationMethod: "self-review-attempt",
			authenticatedAt: NOW,
			now: NOW,
		});
		expect(selfAttestation?.independenceVerified).toBe(false);
	});

	it("caps the delegation profile and refuses promotion readiness above one thousand observations", async () => {
		const { activity, db, engine } = await fixture({
			withPromotionEvidence: true,
		});
		const [seed] = (
			await engine.query(
				"SELECT * FROM competency_observations WHERE id = $1",
				[await firstObservationId(engine)],
			)
		).rows;
		const rows: Record<string, unknown>[] = [];
		for (let index = 1; index <= 1_001; index += 1) {
			const id = `bulk-${String(index).padStart(4, "0")}`;
			const row: typeof seed = {
				...seed,
				id,
				client_observation_id: id,
				input_hash: id,
				execution_opportunity_id: id,
				source_id: id,
				evaluation_run_id: id,
				outcome: "failure",
				metadata: { experienceClusterId: id },
				occurred_at: NOW,
				created_at: NOW,
			};
			rows.push(row);
		}
		await engine.query(
			"INSERT INTO competency_observations SELECT * FROM jsonb_populate_recordset(NULL::competency_observations, $1::jsonb -> 'rows')",
			[{ rows }],
		);

		const profile = await getDelegationProfile(db, tediScope);
		expect(profile.validatedExperience).toMatchObject({
			truncated: true,
			observationsEvaluated: 1_000,
			negativeOpportunities: 1_000,
		});

		await engine.exec(
			"DELETE FROM competency_observations WHERE id BETWEEN 'bulk-0997' AND 'bulk-1001'",
		);
		await expect(
			createPromotionProposal(db, proposalInput("over-observation-cap")),
		).rejects.toMatchObject({
			reason: "ineligible",
			message:
				"Promotion readiness cannot be evaluated from more than 1000 observations",
		});

		// Keep exactly 1,000 rows, including the five attested successes.
		await engine.exec(
			"DELETE FROM competency_observations WHERE id = 'bulk-0996'",
		);
		const { readiness } = await loadPromotionReadiness(db, {
			...tediScope,
			policy: activity.evidencePolicy,
		});
		expect(readiness.metrics.verifiedObservations).toBe(1_000);
	});

	it("resumes a latched approval with the exact current evidence snapshot used by authority", async () => {
		const { db, role, engine } = await fixture({ withPromotionEvidence: true });
		const proposal = await createPromotionProposal(
			db,
			proposalInput("promotion-resume-current-snapshot"),
		);
		await simulateCrashAfterApprovalLatch(engine, proposal.id);
		await reviewObservation(
			db,
			await firstObservationId(engine),
			"late-supporter",
			"supports",
			BEFORE_APPROVAL,
		);

		const applied = await decidePromotionProposal(db, approval(proposal.id));
		const revision = (
			await engine.query(
				"SELECT revision::int FROM earned_delegation_evidence_revisions WHERE organization_id = $1 AND tedi_id = $2",
				[ORG, TEDI],
			)
		).rows[0] as { revision: number };
		expect(applied.status).toBe("applied");
		expect(applied.evidenceSnapshot.appliedEvidenceRevision).toBe(
			revision.revision,
		);
		expect(
			(
				await engine.query(
					"SELECT evidence_snapshot_hash FROM tedi_role_assignments WHERE id = $1",
					[role.id],
				)
			).rows[0],
		).toMatchObject({
			evidence_snapshot_hash: await hashSnapshot(applied.evidenceSnapshot),
		});
	});

	it("cancels a latched approval when resumed evidence regresses", async () => {
		const { db, role, engine } = await fixture({ withPromotionEvidence: true });
		const proposal = await createPromotionProposal(
			db,
			proposalInput("promotion-resume-regressed"),
		);
		await simulateCrashAfterApprovalLatch(engine, proposal.id);
		await reviewObservation(
			db,
			await firstObservationId(engine),
			"late-rejecter",
			"rejects",
			BEFORE_APPROVAL,
		);

		await expect(
			decidePromotionProposal(db, approval(proposal.id)),
		).rejects.toMatchObject({ reason: "ineligible" });
		await expectCancelledDecision(engine, proposal.id);
		await expectUnchangedCareer(engine, role.id);
	});

	it("fails the final CAS when a rejecting attestation lands after the approval latch", async () => {
		const { db, role, engine } = await fixture({ withPromotionEvidence: true });
		const observationId = await firstObservationId(engine);
		const appendLateRejection = async () => {
			await reviewObservation(db, observationId, "late-reviewer", "rejects");
		};
		const proposal = await createPromotionProposal(
			db,
			proposalInput("promotion-raced-attestation"),
		);
		await expect(
			decidePromotionProposal(db, approval(proposal.id), {
				beforeApplicationBatch: appendLateRejection,
			}),
		).rejects.toMatchObject({ reason: "conflict" });
		await expectCancelledDecision(engine, proposal.id);
		await expectUnchangedCareer(engine, role.id);
	});

	it("fails the final CAS when the activity is superseded after the approval latch", async () => {
		const { db, engine } = await fixture();
		const { activity } = await createSingleObservationActivity(
			db,
			engine,
			"engineering.raced-release",
		);
		const supersedeAfterLatch = async () => {
			await createEntrustableActivity(db, nextActivityVersion(activity));
		};
		const proposal = await createPromotionProposal(
			db,
			productionGrantInput("grant-raced-activity", activity.id),
		);
		await expect(
			decidePromotionProposal(db, approval(proposal.id), {
				beforeApplicationBatch: supersedeAfterLatch,
			}),
		).rejects.toMatchObject({ reason: "conflict" });
		expect(
			(
				await engine.query(
					"SELECT COUNT(*)::int AS count FROM tedi_entrustment_grants",
				)
			).rows[0],
		).toMatchObject({ count: 0 });
		await expectCancelledDecision(engine, proposal.id);
	});

	it("stores the scope of an approved grant as a JSON object", async () => {
		const { db, engine } = await fixture();
		const { activity } = await createSingleObservationActivity(
			db,
			engine,
			"engineering.grant-scope",
		);
		const proposal = await createPromotionProposal(
			db,
			productionGrantInput("grant-scope", activity.id),
		);

		await decidePromotionProposal(db, approval(proposal.id));

		const { rows } = await engine.query(
			"SELECT scope FROM tedi_entrustment_grants WHERE last_decision_id = $1",
			[proposal.id],
		);
		expect(rows).toEqual([
			{ scope: expect.objectContaining({ environments: ["production"] }) },
		]);
	});

	it("requires target-environment evidence at proposal and settlement", async () => {
		const { db, engine } = await fixture();
		const { activity, observation } = await createSingleObservationActivity(
			db,
			engine,
			"engineering.production-release",
		);
		const proposal = await createPromotionProposal(
			db,
			productionGrantInput("production-grant", activity.id),
		);

		await engine.query(
			"UPDATE competency_observations SET environment = 'staging' WHERE id = $1",
			[observation.id],
		);
		await expect(
			createPromotionProposal(
				db,
				productionGrantInput("production-grant-after-regression", activity.id),
			),
		).rejects.toMatchObject({ reason: "ineligible" });
		await expect(
			decidePromotionProposal(db, approval(proposal.id)),
		).rejects.toMatchObject({ reason: "ineligible" });
	});

	it("requires a predecessor and atomically stales grants when publishing a new activity head", async () => {
		const { activity, db, role, engine } = await fixture();
		await insertRoleBoundGrant(engine, {
			activityId: activity.id,
			roleAssignmentId: role.id,
		});

		const successor = nextActivityVersion(activity);
		await expect(
			createEntrustableActivity(db, { ...successor, supersedesId: null }),
		).rejects.toMatchObject({ reason: "invalid_transition" });

		await createEntrustableActivity(db, successor);
		expect(
			(
				await engine.query(
					"SELECT status FROM entrustable_activities WHERE id = $1",
					[activity.id],
				)
			).rows[0],
		).toMatchObject({ status: "retired" });
		expect(
			(
				await engine.query(
					"SELECT status, revision::int, restricted_at FROM tedi_entrustment_grants WHERE id = 'grant-1'",
				)
			).rows[0],
		).toMatchObject({
			status: "restricted",
			revision: 2,
			restricted_at: LATER,
		});
	});

	it("revokes role-bound grants atomically with a role change", async () => {
		const { activity, db, role, engine } = await fixture();
		await insertRoleBoundGrant(engine, {
			activityId: activity.id,
			roleAssignmentId: role.id,
		});
		const proposal = await createPromotionProposal(db, {
			...proposalInput("role-change-1"),
			targetCareerStage: null,
			kind: "role_change",
			targetRoleKey: "cmo",
			targetRoleName: "Chief Marketing Officer",
		});
		const applied = await decidePromotionProposal(db, approval(proposal.id));
		expect(applied.status).toBe("applied");
		expect(
			(
				await engine.query(
					"SELECT status, last_decision_id FROM tedi_entrustment_grants WHERE id = 'grant-1'",
				)
			).rows[0],
		).toMatchObject({ status: "revoked", last_decision_id: proposal.id });
		expect(
			(
				await engine.query(
					"SELECT role_key, career_stage FROM tedi_role_assignments WHERE status = 'active'",
				)
			).rows[0],
		).toMatchObject({ role_key: "cmo", career_stage: "shadow" });
	});

	it("pages only this org's pending proposals and applies a listed promotion", async () => {
		const { db, role, engine } = await fixture({ withPromotionEvidence: true });
		const first = await createPromotionProposal(db, proposalInput("list-1"));
		const second = await createPromotionProposal(
			db,
			proposalInput("list-2", "2026-07-20T00:30:00.000Z"),
		);

		const other = await listPromotionDecisions(db, {
			organizationId: "00000000-0000-4000-8000-0000000000ff",
			status: "proposed",
			limit: 10,
		});
		expect(other.decisions).toEqual([]);

		const page1 = await listPromotionDecisions(db, {
			organizationId: ORG,
			status: "proposed",
			limit: 1,
		});
		expect(page1.decisions.map((d) => d.id)).toEqual([second.id]);
		expect(page1.nextCursor).not.toBeNull();
		const page2 = await listPromotionDecisions(db, {
			organizationId: ORG,
			status: "proposed",
			limit: 1,
			cursor: page1.nextCursor,
		});
		expect(page2.decisions.map((d) => d.id)).toEqual([first.id]);
		expect(page2.nextCursor).toBeNull();

		const applied = await decidePromotionProposal(
			db,
			approval(page2.decisions[0]!.id),
		);
		expect(applied.status).toBe("applied");
		expect(
			(
				await engine.query(
					"SELECT career_stage, last_decision_id FROM tedi_role_assignments WHERE id = $1",
					[role.id],
				)
			).rows[0],
		).toMatchObject({
			career_stage: "apprentice",
			last_decision_id: first.id,
		});
		const pending = await listPromotionDecisions(db, {
			organizationId: ORG,
			status: "proposed",
			limit: 10,
		});
		expect(pending.decisions.map((d) => d.id)).toEqual([second.id]);
	});

	it("cancels safely when the role revision changes after proposal", async () => {
		const { db, engine, role } = await fixture({ withPromotionEvidence: true });
		const proposal = await createPromotionProposal(
			db,
			proposalInput("promote-stale"),
		);
		await engine.query(
			"UPDATE tedi_role_assignments SET revision = revision + 1 WHERE id = $1",
			[role.id],
		);

		await expect(
			decidePromotionProposal(db, approval(proposal.id)),
		).rejects.toMatchObject({ reason: "conflict" });
		await expectCancelledDecision(engine, proposal.id);
		await expectUnchangedCareer(engine, role.id);
	});
});
