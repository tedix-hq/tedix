import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createEntrustableActivity } from "./earned-delegation/activities";
import { attestCompetencyObservation } from "./earned-delegation/attestations";
import {
	EarnedDelegationError,
	hashSnapshot,
} from "./earned-delegation/authority-policy";
import { certifyCompetencyObservation } from "./earned-delegation/certification";
import { decidePromotionProposal } from "./earned-delegation/decision-settlement";
import {
	getActiveDelegationEntrustmentProjections,
	getDelegationProfile,
} from "./earned-delegation/entrustments";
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

function insertCanonicalEvalRun(
	sqlite: DatabaseSync,
	input: {
		id: string;
		activity: Pick<
			Awaited<ReturnType<typeof createEntrustableActivity>>,
			"id" | "version" | "rubricHash"
		>;
		recorderType?: "user" | "api_key" | "service";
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
	sqlite
		.prepare(`
			INSERT INTO harness_eval_runs (
				id, harness_version_id, tedi_id, org_id, lane, task_set_id,
				total, passed, failed, mean_score, eligible, metadata, created_at
			) VALUES (?, 'harness-v1', ?, ?, 'locked-test', ?, 1, 1, 0, 0.9, 1, ?, ?)
		`)
		.run(
			input.id,
			TEDI,
			ORG,
			input.id + "-task-set",
			JSON.stringify({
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
				trustedForEarnedDelegation: true,
				earnedDelegationActivityId: input.activity.id,
				earnedDelegationActivityVersion: input.activity.version,
				earnedDelegationRubricHash: input.activity.rubricHash,
				...input.economic,
			}),
			input.createdAt ?? NOW,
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

function seedCompletedWork(
	sqlite: DatabaseSync,
	id: string,
	metadata: Record<string, unknown>,
) {
	sqlite
		.prepare(`
			INSERT INTO work_items (
				id, org_id, title, disposition, metadata,
				created_at, completed_at, admission_spec_revision
			) VALUES (?1, ?2, ?1, 'completed', ?3, ?4, ?4, 'r1')
		`)
		.run(id, ORG, JSON.stringify(metadata), NOW);
}

async function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Cases seed settled checkouts directly; Attempt admission is not under test.
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		DROP TRIGGER work_attempt_admission_update_guard;`);
	sqlite
		.prepare(
			"INSERT INTO tedis (id, organization_id, name, slug) VALUES (?, ?, 'cto', 'cto')",
		)
		.run(TEDI, ORG);
	const db = createDbClient(createD1Facade(sqlite));
	const role = await assignInitialRoleTrack(db, {
		organizationId: ORG,
		tediId: TEDI,
		roleKey: "cto",
		roleName: "Chief Technology Officer",
		now: NOW,
	});
	const activity = await createEntrustableActivity(db, {
		organizationId: ORG,
		key: "engineering.delivery",
		version: 1,
		name: "Engineering delivery",
		taskFamily: "engineering",
		riskLevel: "medium",
		maximumLevel: "autonomous",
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
	});
	const reviewActivity = await createEntrustableActivity(db, {
		organizationId: ORG,
		key: "engineering.review",
		version: 1,
		name: "Engineering review",
		taskFamily: "review",
		riskLevel: "medium",
		maximumLevel: "autonomous",
		actionPatterns: ["code.review"],
		toolIds: ["repo_read"],
		rubric: { version: 1 },
		evidencePolicy: activity.evidencePolicy,
		now: NOW,
	});
	for (let index = 1; index <= 5; index += 1) {
		const observedActivity = index % 2 === 0 ? reviewActivity : activity;
		insertCanonicalEvalRun(sqlite, {
			id: `eval-${index}`,
			activity: observedActivity,
			createdAt: `2026-07-${String(10 + index).padStart(2, "0")}T00:00:00.000Z`,
		});
		const observation = await recordCompetencyObservation(db, {
			...observationInput(observedActivity.id, `eval-${index}`),
			clientObservationId: `observation-${index}`,
		});
		for (const reviewer of ["reviewer-1", "reviewer-2"]) {
			await attestCompetencyObservation(db, {
				organizationId: ORG,
				observationId: observation.id,
				principalType: "user",
				principalId: reviewer,
				verdict: "supports",
				verificationMethod: "independent-review",
				authenticatedAt: NOW,
				now: NOW,
			});
		}
	}
	return { activity, db, reviewActivity, role, sqlite };
}

function insertAppliedGrantDecision(sqlite: DatabaseSync, activityId: string) {
	sqlite
		.prepare(`
			INSERT INTO promotion_decisions (
				id, organization_id, client_proposal_id, input_hash, tedi_id,
				activity_id, kind, status, to_entrustment_level, target_scope,
				target_expires_at, target_next_review_at,
				evidence_observation_ids, evidence_refs, evidence_snapshot,
				proposed_by_type, proposed_by_id, decided_by_type, decided_by_id,
				decided_at, applied_at, created_at, updated_at, proposal_expires_at
			) VALUES (?1, ?2, 'active-grant', 'hash', ?3, ?4, 'grant', 'applied',
				'autonomous', '{}', ?6, ?6, '["observation"]', '["artifact://grant"]',
				'{}', 'user', 'owner-1', 'user', 'owner-2', ?5, ?5, ?5, ?5, ?6)
		`)
		.run(
			"00000000-0000-4000-8000-000000000099",
			ORG,
			TEDI,
			activityId,
			NOW,
			LATER,
		);
}

function insertRoleBoundGrant(
	sqlite: DatabaseSync,
	input: { activityId: string; roleAssignmentId: string },
) {
	sqlite
		.prepare(`
			INSERT INTO tedi_entrustment_grants (
				id, organization_id, tedi_id, role_assignment_id, activity_id,
				level, status, scope, revision, last_certified_at, expires_at,
				next_review_at, restricted_at, reason, last_decision_id,
				activity_version, rubric_hash, evidence_policy_hash,
				evidence_snapshot_hash, granted_by_type, granted_by_id,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, 'autonomous', 'active', ?, 1, ?, ?, ?, NULL,
				NULL, ?, 1, 'rubric-hash', 'policy-hash', 'snapshot-hash',
				'user', 'owner-1', ?, ?)
		`)
		.run(
			"grant-1",
			ORG,
			TEDI,
			input.roleAssignmentId,
			input.activityId,
			JSON.stringify({
				actions: ["code.change"],
				toolIds: ["repo_commit"],
				environments: ["production"],
				spendPermission: "none",
				budgetPolicyId: null,
				constraints: {},
			}),
			NOW,
			"2026-08-20T00:00:00.000Z",
			"2026-08-01T00:00:00.000Z",
			"00000000-0000-4000-8000-000000000099",
			NOW,
			NOW,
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

function firstObservationId(sqlite: DatabaseSync) {
	const row = sqlite
		.prepare(
			"SELECT id FROM competency_observations WHERE client_observation_id = 'observation-1'",
		)
		.get() as { id: string };
	return row.id;
}

function simulateCrashAfterApprovalLatch(
	sqlite: DatabaseSync,
	decisionId: string,
) {
	sqlite
		.prepare(`
			UPDATE promotion_decisions
			SET status = 'approved', decided_by_type = 'user',
				decided_by_id = 'owner-1', decided_at = ?, updated_at = ?
			WHERE id = ? AND status = 'proposed'
		`)
		.run("2026-07-20T00:30:00.000Z", "2026-07-20T00:30:00.000Z", decisionId);
}

async function createSingleObservationActivity(
	db: Awaited<ReturnType<typeof fixture>>["db"],
	sqlite: DatabaseSync,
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
	insertCanonicalEvalRun(sqlite, {
		id: `${key}-eval`,
		activity,
		createdAt: "2026-07-19T00:00:00.000Z",
	});
	const observation = await recordCompetencyObservation(
		db,
		observationInput(activity.id, `${key}-eval`),
	);
	await attestCompetencyObservation(db, {
		organizationId: ORG,
		observationId: observation.id,
		principalType: "user",
		principalId: "reviewer-1",
		verdict: "supports",
		verificationMethod: "independent-review",
		authenticatedAt: NOW,
		now: NOW,
	});
	return { activity, observation };
}

describe("earned delegation D1 settlement", () => {
	it("keeps the active role when newer assignments fill the history limit", async () => {
		const { db, role, sqlite } = await fixture();
		const insertEndedRole = sqlite.prepare(`
			INSERT INTO tedi_role_assignments (
				id, organization_id, tedi_id, role_key, role_name, status,
				assigned_at, stage_changed_at, ended_at
			) VALUES (?1, ?2, ?3, 'former-role', 'Former Role', 'ended', ?4, ?4, ?4)
		`);
		const endedRoleIds = Array.from({ length: 201 }, (_, index) => {
			const id = `ended-role-${index}`;
			const assignedAt = new Date(Date.parse(NOW) + (index + 1) * 1_000);
			insertEndedRole.run(id, ORG, TEDI, assignedAt.toISOString());
			return id;
		});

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
		const { activity, db, reviewActivity, role, sqlite } = await fixture();
		insertAppliedGrantDecision(sqlite, activity.id);
		insertRoleBoundGrant(sqlite, {
			activityId: activity.id,
			roleAssignmentId: role.id,
		});
		const scope = { organizationId: ORG, tediId: TEDI };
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
				...scope,
				activityId,
				enabled,
				setByUserId: "owner-1",
				now: NOW,
			});
		const auditActions = () =>
			sqlite
				.prepare(
					"SELECT action FROM audit_events WHERE resource_id = ? ORDER BY rowid",
				)
				.all(TEDI)
				.map((row) => row.action);

		// Asking for the state the evidence already gives writes nothing.
		expect((await toggle(activity.id, true)).changed).toBe(false);
		expect((await toggle(reviewActivity.id, false)).changed).toBe(false);
		expect(auditActions()).toEqual([]);

		const removed = await toggle(activity.id, false);
		expect(removed.permission).toMatchObject({
			enabled: false,
			source: null,
			earned: { status: "active", level: "autonomous" },
			ownerSetting: { setting: "removed", setByUserId: "owner-1" },
		});
		expect(await inForce()).toEqual([]);
		const profile = await getDelegationProfile(db, { ...scope, now: NOW });
		expect(profile.entrustments[0]?.effectiveStatus).toBe("restricted");
		// The earned record itself is untouched.
		expect(
			sqlite
				.prepare("SELECT status, revision FROM tedi_entrustment_grants")
				.get(),
		).toEqual({ status: "active", revision: 1 });

		const granted = await toggle(reviewActivity.id, true);
		expect(granted.permission).toMatchObject({
			enabled: true,
			source: "granted",
			level: "autonomous",
			earned: null,
		});
		const [ownerProjection] = await projections();
		expect(ownerProjection).toMatchObject({
			activityId: reviewActivity.id,
			level: "autonomous",
			expiresAt: null,
			scope: {
				actions: reviewActivity.actionPatterns,
				toolIds: reviewActivity.toolIds,
				environments: ["production"],
				spendPermission: "none",
			},
		});
		expect(
			(await getDelegationProfile(db, { ...scope, now: NOW })).ownerGrants,
		).toMatchObject([
			{ activity: { id: reviewActivity.id }, grantedByUserId: "owner-1" },
		]);

		// Turning the earned permission back on clears the owner setting.
		const restored = await toggle(activity.id, true);
		expect(restored.permission).toMatchObject({
			enabled: true,
			source: "earned",
			ownerSetting: null,
		});
		expect((await inForce()).sort()).toEqual(
			[activity.id, reviewActivity.id].sort(),
		);
		expect(auditActions()).toEqual([
			"tedi.permission.turned_off",
			"tedi.permission.turned_on",
			"tedi.permission.turned_on",
		]);
		expect(
			(await listTediPermissions(db, { ...scope, now: NOW })).map(
				(permission) => [permission.activity.id, permission.source],
			),
		).toEqual([
			[activity.id, "earned"],
			[reviewActivity.id, "granted"],
		]);

		await createEntrustableActivity(db, nextActivityVersion(reviewActivity));
		expect(await inForce()).toEqual([activity.id]);

		sqlite
			.prepare(
				"UPDATE tedi_role_assignments SET status = 'ended', ended_at = ? WHERE id = ?",
			)
			.run(LATER, role.id);
		expect(await inForce()).toEqual([]);
	});

	it("limits owner-granted activities to the tedi's organization or the platform", async () => {
		const { activity, db, reviewActivity, sqlite } = await fixture();
		const scope = { organizationId: ORG, tediId: TEDI, now: NOW };
		for (const activityId of [activity.id, reviewActivity.id]) {
			await setTediOwnerPermission(db, {
				...scope,
				activityId,
				enabled: true,
				setByUserId: "owner-1",
			});
		}
		// A stale setting can still point to an activity outside the organization.
		const updateActivityOrg = sqlite.prepare(
			"UPDATE entrustable_activities SET organization_id = ? WHERE id = ?",
		);
		updateActivityOrg.run("00000000-0000-4000-8000-000000000003", activity.id);
		updateActivityOrg.run(null, reviewActivity.id);

		const profile = await getDelegationProfile(db, scope);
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
		const { activity, db, sqlite } = await fixture();
		const economic = {
			costMinorUnits: 100,
			costCurrency: "USD",
			ownerReviewMinutes: 30,
			verifiedValueMinorUnits: 12_000,
			verifiedValueCurrency: "USD",
			verifiedValueEventId: "invoice-2026-001",
			verifiedValueEvidenceRef: "ledger://invoice-2026-001",
		};
		const seedEconomicEvidence = (
			id: string,
			value: NonNullable<
				Parameters<typeof insertCanonicalEvalRun>[1]["economic"]
			>,
			executorType: "external_agent" | "tedi" = "tedi",
			executorId = TEDI,
		) => {
			seedCompletedWork(sqlite, id, {
				proof: `artifact://${id}`,
				proofCertifiedAt: NOW,
			});
			sqlite
				.prepare(`
					INSERT INTO work_attempts (
						id, work_item_id, org_id, executor_type, executor_id, executor_session_id, runtime_state,
						outcome, attempt_number, started_at, heartbeat_at, finished_at, metadata
					) VALUES (?1, ?1, ?2, ?3, ?4, ?5, 'finished', 'succeeded', 1, ?6, ?6, ?6, '{}')
				`)
				.run(
					id,
					ORG,
					executorType,
					executorId,
					executorType === "external_agent" ? "session-1" : null,
					NOW,
				);
			insertCanonicalEvalRun(sqlite, { id, activity, economic: value });
			return { ...observationInput(activity.id, id), workItemId: id };
		};
		const first = seedEconomicEvidence(
			"valued",
			economic,
			"external_agent",
			"codex",
		);
		await expect(recordCompetencyObservation(db, first)).rejects.toMatchObject({
			reason: "ineligible",
		});

		sqlite
			.prepare("UPDATE work_attempts SET executor_id = ? WHERE id = 'valued'")
			.run(TEDI);
		await expect(recordCompetencyObservation(db, first)).rejects.toMatchObject({
			reason: "ineligible",
		});

		sqlite
			.prepare(
				"UPDATE work_attempts SET executor_type = 'tedi', executor_session_id = NULL WHERE id = 'valued'",
			)
			.run();
		const observation = await recordCompetencyObservation(db, first);
		for (const reviewer of ["value-reviewer-1", "value-reviewer-2"]) {
			await attestCompetencyObservation(db, {
				organizationId: ORG,
				observationId: observation.id,
				principalType: "user",
				principalId: reviewer,
				verdict: "supports",
				verificationMethod: "accounting-and-work-review",
				authenticatedAt: NOW,
				now: NOW,
			});
		}
		expect(
			sqlite
				.prepare(
					"SELECT executor_type, executor_id FROM delegation_value_claims",
				)
				.get(),
		).toMatchObject({ executor_type: "tedi", executor_id: TEDI });
		// Unvalued proof-certified Work still contributes review time and cost.
		const unvaluedObservation = await recordCompetencyObservation(
			db,
			seedEconomicEvidence("unvalued", {
				costMinorUnits: 300,
				costCurrency: "USD",
				ownerReviewMinutes: 15,
			}),
		);
		for (const reviewer of ["unvalued-reviewer-1", "unvalued-reviewer-2"]) {
			await attestCompetencyObservation(db, {
				organizationId: ORG,
				observationId: unvaluedObservation.id,
				principalType: "user",
				principalId: reviewer,
				verdict: "supports",
				verificationMethod: "accounting-and-work-review",
				authenticatedAt: NOW,
				now: NOW,
			});
		}
		const partialProfile = await getDelegationProfile(db, {
			organizationId: ORG,
			tediId: TEDI,
			now: NOW,
		});
		expect(partialProfile.delegationYield).toMatchObject({
			measurementStatus: "partial",
			issuedOpportunities: 2,
			reviewedOpportunities: 2,
			valueCertifiedOpportunities: 1,
			ownerReviewMinutes: 45,
		});
		expect(partialProfile.delegationYield.costByCurrency).toContainEqual({
			currency: "USD",
			costMinorUnits: 400,
		});
		expect(partialProfile.delegationYield.valueByCurrency).toMatchObject([
			{
				verifiedValueMinorUnits: 12_000,
				valuePerOwnerReviewHourMinorUnits: null,
			},
		]);

		await expect(
			recordCompetencyObservation(
				db,
				seedEconomicEvidence("valued-again", economic),
			),
		).rejects.toMatchObject({ reason: "conflict" });
	});

	it("requires a scoped canonical evaluation and rejects rubric reuse and self-recorded runs", async () => {
		const { activity, db, reviewActivity, sqlite } = await fixture();
		await expect(
			recordCompetencyObservation(
				db,
				observationInput(activity.id, "missing-eval"),
			),
		).rejects.toMatchObject({ reason: "out_of_scope" });
		await expect(
			recordCompetencyObservation(
				db,
				observationInput(reviewActivity.id, "eval-1"),
			),
		).rejects.toMatchObject({ reason: "out_of_scope" });

		const row = sqlite
			.prepare("SELECT metadata FROM harness_eval_runs WHERE id = 'eval-1'")
			.get() as { metadata: string };
		const metadata = JSON.parse(row.metadata) as Record<string, unknown>;
		sqlite
			.prepare("UPDATE harness_eval_runs SET metadata = ? WHERE id = 'eval-1'")
			.run(
				JSON.stringify({
					...metadata,
					recordedByPrincipalType: "tedi",
					recordedByPrincipalId: TEDI,
					trustedForEarnedDelegation: false,
				}),
			);
		await expect(
			recordCompetencyObservation(db, {
				...observationInput(activity.id, "eval-1"),
			}),
		).rejects.toMatchObject({ reason: "invalid_transition" });
	});

	it("treats the canonical run recorder, not its API-key registrar, as the evaluator", async () => {
		const { activity, db, sqlite } = await fixture();
		insertCanonicalEvalRun(sqlite, {
			id: "user-recorded-eval",
			activity,
			recorderType: "user",
			recorderId: "source-author",
		});
		const observation = await recordCompetencyObservation(db, {
			...observationInput(activity.id, "user-recorded-eval"),
			evaluatorId: "registrar-key",
		});
		const sourceAuthorAttestation = await attestCompetencyObservation(db, {
			organizationId: ORG,
			observationId: observation.id,
			principalType: "user",
			principalId: "source-author",
			verdict: "supports",
			verificationMethod: "source-self-review",
			authenticatedAt: NOW,
			now: NOW,
		});
		expect(sourceAuthorAttestation?.independenceVerified).toBe(false);
	});

	it.each([
		{ proof: true, verdict: "supports" },
		{ proof: false, verdict: "rejects" },
	])(
		"records $verdict for terminal Work with certified proof=$proof",
		async ({ proof, verdict }) => {
			const { activity, db, sqlite } = await fixture();
			const observationId = firstObservationId(sqlite);
			seedCompletedWork(sqlite, "proof-work", {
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
			sqlite
				.prepare(
					"UPDATE competency_observations SET work_item_id = 'proof-work' WHERE id = ?",
				)
				.run(observationId);

			const result = await certifyCompetencyObservation(db, {
				organizationId: ORG,
				observationId,
				now: NOW,
			});
			expect(result.checks.proofGatedWorkItem).toBe(proof);
			expect(result.attestation).toMatchObject({
				principalType: "certification_service",
				verdict,
				independenceVerified: true,
			});
		},
	);

	it("derives opportunity identity server-side and rejects evaluator self-attestation as independent", async () => {
		const { activity, db, sqlite } = await fixture();
		const existingId = firstObservationId(sqlite);
		const replay = await recordCompetencyObservation(db, {
			...observationInput(activity.id, "eval-1"),
			clientObservationId: "observation-1",
			environment: "forged-environment",
			outcome: "failure",
			complexity: 0,
			heldOut: false,
			occurredAt: LATER,
		});
		expect(replay).toMatchObject({
			id: existingId,
			sourceKind: "harness_eval_run",
			sourceId: "eval-1",
			outcome: "success",
			complexity: 0.8,
			heldOut: true,
		});
		expect(replay.executionOpportunityId).not.toBe("caller-opportunity");

		const selfAttestation = await attestCompetencyObservation(db, {
			organizationId: ORG,
			observationId: existingId,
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
		const { activity, db, sqlite } = await fixture();
		const seed = sqlite
			.prepare(
				"SELECT * FROM competency_observations WHERE client_observation_id = 'observation-1'",
			)
			.get() as Record<string, null | number | bigint | string | Uint8Array>;
		const columns = Object.keys(seed);
		const insert = sqlite.prepare(
			`INSERT INTO competency_observations (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		);
		sqlite.exec("BEGIN");
		try {
			for (let index = 1; index <= 1_001; index += 1) {
				const suffix = String(index).padStart(4, "0");
				const row: Record<
					string,
					null | number | bigint | string | Uint8Array
				> = {
					...seed,
					id: `bulk-${suffix}`,
					client_observation_id: `bulk-client-${suffix}`,
					input_hash: `bulk-hash-${suffix}`,
					execution_opportunity_id: `bulk-opportunity-${suffix}`,
					source_id: `bulk-eval-${suffix}`,
					evaluation_run_id: `bulk-eval-${suffix}`,
					outcome: "failure",
					metadata: JSON.stringify({
						experienceClusterId: `bulk-cluster-${suffix}`,
					}),
					occurred_at: NOW,
					created_at: NOW,
				};
				insert.run(...columns.map((column) => row[column] ?? null));
			}
			sqlite.exec("COMMIT");
		} catch (error) {
			sqlite.exec("ROLLBACK");
			throw error;
		}

		const profile = await getDelegationProfile(db, {
			organizationId: ORG,
			tediId: TEDI,
			now: NOW,
		});
		expect(profile.validatedExperience).toMatchObject({
			truncated: true,
			observationsEvaluated: 1_000,
			negativeOpportunities: 1_000,
			standing: "contested",
		});

		sqlite.exec(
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
		sqlite.exec("DELETE FROM competency_observations WHERE id = 'bulk-0996'");
		const { readiness } = await loadPromotionReadiness(db, {
			organizationId: ORG,
			tediId: TEDI,
			policy: activity.evidencePolicy,
			now: NOW,
		});
		expect(readiness.metrics).toMatchObject({
			verifiedObservations: 1_000,
			distinctVerifierPrincipals: 2,
		});
	});

	it("resumes a latched approval with the exact current evidence snapshot used by authority", async () => {
		const { db, role, sqlite } = await fixture();
		const proposal = await createPromotionProposal(
			db,
			proposalInput("promotion-resume-current-snapshot"),
		);
		simulateCrashAfterApprovalLatch(sqlite, proposal.id);
		const observationId = firstObservationId(sqlite);
		await attestCompetencyObservation(db, {
			organizationId: ORG,
			observationId,
			principalType: "user",
			principalId: "late-supporter",
			verdict: "supports",
			verificationMethod: "late-independent-review",
			authenticatedAt: "2026-07-20T00:45:00.000Z",
			now: "2026-07-20T00:45:00.000Z",
		});

		const applied = await decidePromotionProposal(db, approval(proposal.id));
		const revision = sqlite
			.prepare(
				"SELECT revision FROM earned_delegation_evidence_revisions WHERE organization_id = ? AND tedi_id = ?",
			)
			.get(ORG, TEDI) as { revision: number };
		expect(applied.status).toBe("applied");
		expect(applied.evidenceSnapshot.appliedEvidenceRevision).toBe(
			revision.revision,
		);
		expect(
			sqlite
				.prepare(
					"SELECT evidence_snapshot_hash FROM tedi_role_assignments WHERE id = ?",
				)
				.get(role.id),
		).toMatchObject({
			evidence_snapshot_hash: await hashSnapshot(applied.evidenceSnapshot),
		});
	});

	it("cancels a latched approval when resumed evidence regresses", async () => {
		const { db, role, sqlite } = await fixture();
		const proposal = await createPromotionProposal(
			db,
			proposalInput("promotion-resume-regressed"),
		);
		simulateCrashAfterApprovalLatch(sqlite, proposal.id);
		const observationId = firstObservationId(sqlite);
		await attestCompetencyObservation(db, {
			organizationId: ORG,
			observationId,
			principalType: "user",
			principalId: "late-rejecter",
			verdict: "rejects",
			verificationMethod: "late-independent-review",
			authenticatedAt: "2026-07-20T00:45:00.000Z",
			now: "2026-07-20T00:45:00.000Z",
		});

		await expect(
			decidePromotionProposal(db, approval(proposal.id)),
		).rejects.toMatchObject({ reason: "ineligible" });
		expect(
			sqlite
				.prepare("SELECT status FROM promotion_decisions WHERE id = ?")
				.get(proposal.id),
		).toMatchObject({ status: "cancelled" });
		expect(
			sqlite
				.prepare("SELECT career_stage FROM tedi_role_assignments WHERE id = ?")
				.get(role.id),
		).toMatchObject({ career_stage: "shadow" });
	});

	it("fails the final CAS when a rejecting attestation lands after the approval latch", async () => {
		const { db, role, sqlite } = await fixture();
		const observationId = firstObservationId(sqlite);
		const appendLateRejection = async () => {
			await attestCompetencyObservation(db, {
				organizationId: ORG,
				observationId,
				principalType: "user",
				principalId: "late-reviewer",
				verdict: "rejects",
				verificationMethod: "late-independent-review",
				authenticatedAt: NOW,
				now: NOW,
			});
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
		expect(
			sqlite
				.prepare("SELECT career_stage FROM tedi_role_assignments WHERE id = ?")
				.get(role.id),
		).toMatchObject({ career_stage: "shadow" });
		expect(
			sqlite
				.prepare("SELECT status FROM promotion_decisions WHERE id = ?")
				.get(proposal.id),
		).toMatchObject({ status: "cancelled" });
	});

	it("fails the final CAS when the activity is superseded after the approval latch", async () => {
		const { db, sqlite } = await fixture();
		const { activity } = await createSingleObservationActivity(
			db,
			sqlite,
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
			sqlite
				.prepare("SELECT COUNT(*) AS count FROM tedi_entrustment_grants")
				.get(),
		).toMatchObject({ count: 0 });
		expect(
			sqlite
				.prepare("SELECT status FROM promotion_decisions WHERE id = ?")
				.get(proposal.id),
		).toMatchObject({ status: "cancelled" });
	});

	it("requires target-environment evidence at proposal and settlement", async () => {
		const { db, sqlite } = await fixture();
		const { activity, observation } = await createSingleObservationActivity(
			db,
			sqlite,
			"engineering.production-release",
		);
		const proposal = await createPromotionProposal(
			db,
			productionGrantInput("production-grant", activity.id),
		);

		sqlite
			.prepare(
				"UPDATE competency_observations SET environment = 'staging' WHERE id = ?",
			)
			.run(observation.id);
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
		const { activity, db, role, sqlite } = await fixture();
		insertRoleBoundGrant(sqlite, {
			activityId: activity.id,
			roleAssignmentId: role.id,
		});

		const successor = nextActivityVersion(activity);
		await expect(
			createEntrustableActivity(db, { ...successor, supersedesId: null }),
		).rejects.toMatchObject({ reason: "invalid_transition" });

		await createEntrustableActivity(db, successor);
		expect(
			sqlite
				.prepare("SELECT status FROM entrustable_activities WHERE id = ?")
				.get(activity.id),
		).toMatchObject({ status: "retired" });
		expect(
			sqlite
				.prepare(
					"SELECT status, revision, restricted_at FROM tedi_entrustment_grants WHERE id = 'grant-1'",
				)
				.get(),
		).toMatchObject({
			status: "restricted",
			revision: 2,
			restricted_at: LATER,
		});
	});

	it("revokes role-bound grants atomically with a role change", async () => {
		const { activity, db, role, sqlite } = await fixture();
		insertRoleBoundGrant(sqlite, {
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
			sqlite
				.prepare(
					"SELECT status, last_decision_id FROM tedi_entrustment_grants WHERE id = 'grant-1'",
				)
				.get(),
		).toMatchObject({ status: "revoked", last_decision_id: proposal.id });
		expect(
			sqlite
				.prepare(
					"SELECT role_key, career_stage FROM tedi_role_assignments WHERE status = 'active'",
				)
				.get(),
		).toMatchObject({ role_key: "cmo", career_stage: "shadow" });
	});

	it("pages only this org's pending proposals and applies a listed promotion", async () => {
		const { db, role, sqlite } = await fixture();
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
			sqlite
				.prepare(
					"SELECT career_stage, last_decision_id FROM tedi_role_assignments WHERE id = ?",
				)
				.get(role.id),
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
		const { db, sqlite, role } = await fixture();
		const proposal = await createPromotionProposal(
			db,
			proposalInput("promote-stale"),
		);
		sqlite
			.prepare(
				"UPDATE tedi_role_assignments SET revision = revision + 1 WHERE id = ?",
			)
			.run(role.id);

		await expect(
			decidePromotionProposal(db, approval(proposal.id)),
		).rejects.toBeInstanceOf(EarnedDelegationError);
		expect(
			sqlite
				.prepare("SELECT status FROM promotion_decisions WHERE id = ?")
				.get(proposal.id),
		).toMatchObject({ status: "cancelled" });
		expect(
			sqlite
				.prepare("SELECT career_stage FROM tedi_role_assignments WHERE id = ?")
				.get(role.id),
		).toMatchObject({ career_stage: "shadow" });
	});
});
