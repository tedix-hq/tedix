import { grantLaneAttempt } from "./lane-attempt-grants";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import type { WorkBudgetScope } from "../../schema/work-factory";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createWorkItem, acceptWorkItem } from "./crud";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-reads";
import { deriveWorkItemReadiness } from "./readiness";
import { listWorkItemReadinessProjection } from "./readiness-projection";
import {
	WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
	WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
} from "./admissions";
import {
	evaluateAndRecordWorkAdmission,
	prepareWorkAdmission,
	previewWorkAdmission,
} from "./admission-record";
import { replaceWorkAdmissionSpecification } from "./admission-specifications";
import {
	evaluateWorkAdmissionApprovals,
	requiredWorkAdmissionAuthorities,
} from "./admission-approval-policy";
import { proposeWorkApproval, decideWorkApproval } from "./approvals";
import {
	createOsApprovalRule,
	getOrganizationApprovalPolicy,
	setOsApprovalRuleEnabled,
} from "../os-approval-rules";
import { createDbClient } from "../../client";
import { createApprovalRequest, resolveApprovalRequest } from "../approvals";
import {
	heartbeatWorkItemAttempt,
	startWorkItemAttempt,
	settleWorkItemAttempt,
} from "./attempts";
import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import {
	createWorkBudgetEnvelope,
	creditBudgetCardCurrent,
	findSessionWorkItem,
	getCreditBudgetsForWorkItem,
	listWorkBudgetEnvelopes,
	updateWorkBudgetEnvelope,
} from "./budgets";
import { deliverCreditBudgetAlert } from "./credit-budget-alerts";
import { releaseWorkAdmissionHolds } from "./resources";
import { respondToWorkInteraction } from "./interaction-responses";
import { createWorkInteraction } from "./interactions";
import {
	reviewWorkInteraction,
	recordWorkInteractionReviewWake,
} from "./interaction-reviews";
import { listReadyWork, listReadyWorkExecutionClusters } from "./scheduler";
import { nudgeLaneHandoffs } from "./lane-handoffs";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import { listDueWorkInteractionReviews } from "./interaction-reviews";

function migrated() {
	return createMigratedSqlite();
}

// Build the template at collection: a cold chain replay inside a timed
// test lets shared-machine load decide the verdict.
migrated().close();

function expectAbort(run: () => unknown, pattern: RegExp) {
	expect(run).toThrow(pattern);
}
/**
 * A live, bounded operational purpose exception for fixture work items.
 * Undeclared purpose (`work_class IS NULL`) is not schedulable or admissible,
 * so every fixture row that must reach the candidate set or authoritative
 * admission carries a real purpose. These fixtures exercise scheduler and
 * admission mechanics rather than objective delivery, so an operational
 * `hygiene` class with a live exception is the honest declaration. Chosen to
 * outlive every `now` used in this file while staying inside the 30-day
 * exception ceiling measured from the fixture `created_at` (2026-08-20).
 */
const LIVE_PURPOSE_EXCEPTION = "2026-09-01T00:00:00.000Z";

function seedCore(db: DatabaseSync) {
	db.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Org','org');
		INSERT INTO users(id,email) VALUES('user','user@example.com');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('member','org','user','user','user@example.com','active');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('project','org','project','Project','2026-08-20T00:00:00.000Z');
		INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('work','org','Work','completed','hygiene','${LIVE_PURPOSE_EXCEPTION}','revision-1','2026-08-20T00:00:00.000Z');
	`);
}
function seedTedi(db: DatabaseSync) {
	db.exec(
		"INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi','org','Tedi','tedi')",
	);
}
function seedCodexSession(db: DatabaseSync) {
	db.exec(`
		INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES('runner','org','runner','Runner','api_key','fixture-key','system','fixture');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
		VALUES('session','org','runner','codex:fixture','codex','1','fixture','fixture','1','verified','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z');
	`);
	return {
		executorType: "external_agent" as const,
		executorId: "runner",
		executorSessionId: "session",
		externalSessionKey: "codex:fixture",
	};
}
function admitWithCapacity(
	db: DatabaseSync,
	{
		work = "work",
		admission = "admission",
		pool = "pool",
		envelope = "envelope",
	} = {},
) {
	db.exec(
		`UPDATE work_items SET disposition='accepted' WHERE id='${work}'; INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('${pool}','org','browser','exclusive',1,'2026-08-20T00:00:00.000Z'); INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','${work}','browser',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('${envelope}','org','work_item','${work}',100,60,'USD','2026-08-20T00:00:00.000Z'); INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT '${admission}','org',id,version,admission_spec_revision,'tedi','tedi','admitted','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id='${work}'; INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('rr-${admission}','org','${admission}','${work}','${pool}',1,'browser',1,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z'); INSERT INTO work_budget_reservations(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at) VALUES('br-${admission}','org','${admission}','${work}','${envelope}',1,60,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')`,
	);
}

function seedAdmissionFacts(
	db: DatabaseSync,
	{ resources = 0, budgets = 0 }: { resources?: number; budgets?: number },
) {
	const insertPool = db.prepare(
		"INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES(?,'org',?,'capacity',1,'2026-08-20T00:00:00.000Z')",
	);
	const insertRequirement = db.prepare(
		"INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work',?,1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
	);
	for (let index = 0; index < resources; index++) {
		const key = `resource-${index.toString().padStart(4, "0")}`;
		insertPool.run(`pool-${key}`, key);
		insertRequirement.run(key);
	}
	const insertCase = db.prepare(
		"INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES(?,'org','project',?,'incident','investigating','system','tedix','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
	);
	const insertCaseItem = db.prepare(
		"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES(?,'org',?,'work','2026-08-20T00:00:00.000Z')",
	);
	const insertEnvelope = db.prepare(
		"INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES(?,'org','case',?,10,1,'USD','2026-08-20T00:00:00.000Z')",
	);
	for (let index = 0; index < budgets; index++) {
		const caseId = `budget-case-${index.toString().padStart(4, "0")}`;
		insertCase.run(caseId, caseId);
		insertCaseItem.run(`link-${caseId}`, caseId);
		insertEnvelope.run(`budget-${index.toString().padStart(4, "0")}`, caseId);
	}
}

describe("migrated Work factory raw-D1 invariants", () => {
	it("starts a person's Work in auto and retains purpose and approval checks in strict mode", async () => {
		for (const mode of [null, "auto", "ask_every_time"] as const) {
			const sqlite = migrated();
			try {
				seedCore(sqlite);
				seedTedi(sqlite);
				sqlite
					.prepare("UPDATE organizations SET metadata=? WHERE id='org'")
					.run(JSON.stringify(mode ? { defaultApprovalMode: mode } : {}));
				const db = createDbQueryClient(createD1Facade(sqlite));
				const now = "2026-08-28T01:00:00.000Z";
				const strict = mode === "ask_every_time";
				for (const source of ["person", "chat", "run", "legacy"] as const) {
					await createWorkItem(db, {
						id: source,
						orgId: "org",
						title: "Review the implementation",
						description: "Check the delegated change",
						projectId: "project",
						accountableOwnerType: "user",
						accountableOwnerId: "user",
						riskLevel: "high",
						createdBy:
							source === "person" || source === "legacy"
								? { type: "user", id: "user" }
								: source === "chat"
									? { type: "tedi", id: "tedi" }
									: { type: "external_agent", id: "runner" },
						...(source === "person"
							? {
									workClass: "hygiene",
									purposeExceptionExpiresAt: "2026-08-21T00:00:00.000Z",
								}
							: {}),
						createdAt: "2026-08-20T00:00:00.000Z",
					});
					const item = await acceptWorkItem(db, {
						orgId: "org",
						workItemId: source,
						actor: { type: "user", id: "user" },
						acceptanceContract: {
							version: 1,
							doneLooksLike: "The review is recorded",
						},
						acceptedAt: "2026-08-20T01:00:00.000Z",
					});
					if (source === "legacy")
						sqlite.exec(
							"UPDATE work_items SET accountable_owner_type=NULL WHERE id='legacy'",
						);
					// Start directly, before a readiness read can create any receipts.
					const admission = await prepareWorkAdmission(db, {
						id: `start-${source}`,
						orgId: "org",
						workItemId: source,
						expectedWorkItemVersion: item.version,
						expectedAdmissionSpecRevision: item.admissionSpecRevision,
						executorType: "tedi",
						executorId: "tedi",
						leaseTtlMs: 60_000,
						now,
					}).catch((error) => {
						if (!strict) throw error;
						expect(error).toMatchObject({ rejectionCode: "approval_blocked" });
						return null;
					});
					if (!strict) {
						expect(admission).not.toBeNull();
						const { attempt } = await startWorkItemAttempt(db, {
							priceRunnerSample: async () => null,
							orgId: "org",
							workItemId: source,
							admissionId: admission!.id,
							executor: { type: "tedi", id: "tedi" },
							admission: admission!,
							expiresAt: admission!.expiresAt,
							startedAt: now,
						});
						const event = sqlite
							.prepare("SELECT payload FROM work_events WHERE id=?")
							.get(`start-${source}`);
						const terms = JSON.parse(event!.payload as string).taskContract;
						expect(terms.goal).toContain("Check the delegated change");
						expect(terms.deadline > now).toBe(true);
						// End the Attempt without a result so the Work stays open; a
						// success would hand it in for review.
						await settleWorkItemAttempt(db, {
							orgId: "org",
							workItemId: source,
							attemptId: attempt.id,
							executor: { type: "tedi", id: "tedi" },
							outcome: "failed",
							settledAt: now,
						});
					}
					const readiness = await deriveWorkItemReadiness(db, {
						orgId: "org",
						workItemId: source,
						derivedAt: now,
					});
					expect(readiness.state, `${mode}:${source}`).toBe(
						strict ? "purpose_blocked" : "ready",
					);
				}
				const queued = await listReadyWork(db, {
					orgId: "org",
					now,
					executorType: "tedi",
					executorId: "tedi",
				});
				expect(queued.data.map((row) => row.workItem.id).sort()).toEqual(
					strict ? [] : ["chat", "legacy", "person", "run"],
				);
				const projection = await listWorkItemReadinessProjection(db, {
					orgId: "org",
					observedAt: now,
				});
				expect(
					projection.data.every(
						(row) =>
							row.readiness.state === (strict ? "purpose_blocked" : "ready"),
					),
				).toBe(true);
				if (!strict) {
					const item = await updateWorkItemSpecification(db, {
						orgId: "org",
						workItemId: "chat",
						actor: { type: "tedi", id: "tedi" },
						requiredAuthorities: ["human:consent"],
						updatedAt: now,
					});
					expect(
						(
							await evaluateAndRecordWorkAdmission(db, {
								id: "reserved",
								orgId: "org",
								workItemId: item.id,
								expectedWorkItemVersion: item.version,
								expectedAdmissionSpecRevision: item.admissionSpecRevision,
								executorType: "tedi",
								executorId: "tedi",
								leaseTtlMs: 60_000,
								now,
							})
						).rejectionCode,
					).toBe("approval_blocked");
				}
			} finally {
				sqlite.close();
			}
		}
	});
	it("admits version-bound owner delegation while keeping agent Work and reserved authorities strict", async () => {
		const sqlite = migrated();
		try {
			seedCore(sqlite);
			sqlite.exec(
				`UPDATE organizations SET metadata='{"defaultApprovalMode":"ask_every_time"}' WHERE id='org'`,
			);
			seedTedi(sqlite);
			const executor = seedCodexSession(sqlite);
			const db = createDbQueryClient(createD1Facade(sqlite));
			const owner = { type: "user" as const, id: "user" };
			const agent = { type: "tedi" as const, id: "tedi" };
			const now = "2026-08-20T01:00:00.000Z";
			for (const source of [
				"created",
				"accepted",
				"started",
				"agent",
			] as const) {
				await createWorkItem(db, {
					id: source,
					orgId: "org",
					title: "Review the local implementation",
					projectId: "project",
					accountableOwnerType: "user",
					accountableOwnerId: "user",
					riskLevel: "high",
					createdBy: source === "created" ? owner : agent,
					createdAt: "2026-08-20T00:00:00.000Z",
					metadata: { ownerStarted: true, createdOwnerDelegation: "user" },
				});
				let item = await acceptWorkItem(db, {
					orgId: "org",
					workItemId: source,
					actor: source === "accepted" ? owner : agent,
					acceptanceContract: {
						version: 1,
						doneLooksLike: "The implementation is reviewed",
					},
					acceptedAt: now,
				});
				if (source === "created")
					expect(
						sqlite
							.prepare(
								"SELECT COUNT(*) AS total FROM work_approval_proposals WHERE work_item_id='created' AND status='approved'",
							)
							.get(),
					).toMatchObject({ total: 0 });
				if (source === "started")
					item = await updateWorkItemSpecification(db, {
						orgId: "org",
						workItemId: source,
						actor: owner,
						executorReference: { type: "external_agent" as const, id: "codex" },
						updatedAt: now,
					});
				const readiness = await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: source,
					derivedAt: now,
				});
				expect(readiness.state, source).toBe(
					["agent", "created"].includes(source) ? "purpose_blocked" : "ready",
				);
				const admission = await evaluateAndRecordWorkAdmission(db, {
					id: `owner-${source}`,
					orgId: "org",
					workItemId: source,
					expectedWorkItemVersion: item.version,
					expectedAdmissionSpecRevision: item.admissionSpecRevision,
					...executor,
					leaseTtlMs: 60_000,
					now,
				});
				expect(admission.decision).toBe(
					["agent", "created"].includes(source) ? "rejected" : "admitted",
				);
				if (["agent", "created"].includes(source))
					expect(admission.rejectionCode).toBe("approval_blocked");
			}
			const queued = await listReadyWork(db, {
				orgId: "org",
				now,
				...executor,
			});
			expect(queued.data.map((row) => row.workItem.id).sort()).toEqual([
				"accepted",
				"started",
			]);
			const projection = await listWorkItemReadinessProjection(db, {
				orgId: "org",
				observedAt: now,
			});
			expect(
				projection.data.find((row) => row.workItem.id === "accepted")?.readiness
					.state,
			).toBe("ready");
			await updateWorkItemSpecification(db, {
				orgId: "org",
				workItemId: "started",
				actor: agent,
				executorReference: { type: "external_agent" as const, id: "codex" },
				laneDispatch: { state: "ready" },
				updatedAt: now,
			});
			expect(
				(
					await deriveWorkItemReadiness(db, {
						orgId: "org",
						workItemId: "started",
						derivedAt: now,
					})
				).state,
			).toBe("ready");
			for (const [id, patch, blocker] of [
				["created", { title: "A different task" }, "approval_blocked"],
				["accepted", { riskLevel: "critical" as const }, "approval_blocked"],
				[
					"started",
					{ requiredAuthorities: ["human:consent"] as string[] },
					"approval_blocked",
				],
			] as const) {
				const item = await updateWorkItemSpecification(db, {
					orgId: "org",
					workItemId: id,
					actor: id === "created" ? agent : owner,
					...(id === "created"
						? {}
						: {
								executorReference: {
									type: "external_agent" as const,
									id: "codex",
								},
							}),
					...patch,
					updatedAt: now,
				});
				const admission = await evaluateAndRecordWorkAdmission(db, {
					id: `changed-${id}`,
					orgId: "org",
					workItemId: id,
					expectedWorkItemVersion: item.version,
					expectedAdmissionSpecRevision: item.admissionSpecRevision,
					...executor,
					leaseTtlMs: 60_000,
					now,
				});
				expect(admission.rejectionCode).toBe(blocker);
			}
		} finally {
			sqlite.close();
		}
	});

	it.each([false, true])(
		"expires owner start approval across readiness, scheduling and admission (legacy receipt: %s)",
		async (legacy) => {
			const sqlite = migrated();
			try {
				seedCore(sqlite);
				sqlite.exec(
					`UPDATE organizations SET metadata='{"defaultApprovalMode":"ask_every_time"}' WHERE id='org'`,
				);
				seedTedi(sqlite);
				const db = createDbQueryClient(createD1Facade(sqlite));
				const now = "2026-08-20T01:00:00.000Z";
				await createWorkItem(db, {
					id: "expiry",
					orgId: "org",
					title: "Bounded delegation",
					projectId: "project",
					accountableOwnerType: "user",
					accountableOwnerId: "user",
					riskLevel: "high",
					createdBy: { type: "tedi", id: "tedi" },
					createdAt: now,
				});
				const item = await acceptWorkItem(db, {
					orgId: "org",
					workItemId: "expiry",
					actor: { type: "user", id: "user" },
					acceptanceContract: { version: 1, doneLooksLike: "Review complete" },
					acceptedAt: now,
				});
				expect(
					sqlite
						.prepare(
							"SELECT expires_at FROM work_approval_proposals WHERE work_item_id='expiry'",
						)
						.get(),
				).toMatchObject({ expires_at: "2026-08-21T01:00:00.000Z" });
				if (legacy)
					sqlite.exec(
						"INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at) SELECT 'legacy',org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,'9999-12-31T23:59:59.999Z',created_at FROM work_approval_proposals WHERE work_item_id='expiry'; INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES('legacy-decision','legacy',2,'approved','user','user','Owner delegated','2026-08-20T01:00:00.000Z'); UPDATE work_items SET work_class='hygiene',purpose_exception_expires_at='2026-08-25T01:00:00.000Z' WHERE id='expiry'",
					);
				for (const [at, ready] of [
					["2026-08-21T00:59:59.000Z", true],
					["2026-08-21T01:00:00.000Z", false],
					["2026-08-21T01:00:01.000Z", false],
				] as const) {
					expect(
						(
							await deriveWorkItemReadiness(db, {
								orgId: "org",
								workItemId: item.id,
								derivedAt: at,
							})
						).state,
					).toBe(
						ready ? "ready" : legacy ? "approval_blocked" : "purpose_blocked",
					);
					expect(
						(
							await listReadyWork(db, {
								orgId: "org",
								now: at,
								executorType: "tedi",
								executorId: "tedi",
							})
						).data.map((row) => row.workItem.id),
					).toEqual(ready ? [item.id] : []);
					expect(
						(
							await listWorkItemReadinessProjection(db, {
								orgId: "org",
								observedAt: at,
							})
						).data.find((row) => row.workItem.id === item.id)?.readiness.state,
					).toBe(
						ready ? "ready" : legacy ? "approval_blocked" : "purpose_blocked",
					);
					const admission = await evaluateAndRecordWorkAdmission(db, {
						id: `expiry-${at}`,
						orgId: "org",
						workItemId: item.id,
						expectedWorkItemVersion: item.version,
						expectedAdmissionSpecRevision: item.admissionSpecRevision,
						executorType: "tedi",
						executorId: "tedi",
						leaseTtlMs: 60_000,
						now: at,
					});
					expect(admission.decision).toBe(ready ? "admitted" : "rejected");
				}
			} finally {
				sqlite.close();
			}
		},
	);

	it("fails admission approval evaluation closed for stale or malformed receipts", () => {
		const item = {
			id: "work",
			version: 2,
			requiredAuthorities: ["deploy", "deploy"],
			riskLevel: "high" as const,
		};
		const invalidReceipts = [
			{
				workItemId: "work",
				workItemVersion: 1,
				authorityKey: "deploy",
				action: "admission",
			},
			{
				workItemId: "other",
				workItemVersion: 2,
				authorityKey: "risk:high",
				action: "admission",
			},
			{
				workItemId: "work",
				workItemVersion: 2,
				authorityKey: "deploy",
				action: "evaluate_repair",
			},
		];
		expect(evaluateWorkAdmissionApprovals(item, invalidReceipts)).toEqual({
			requiredAuthorities: ["deploy", "risk:high"],
			satisfiedAuthorities: [],
			missingAuthorities: ["deploy", "risk:high"],
			satisfied: false,
		});
		expect(
			evaluateWorkAdmissionApprovals(item, [
				{
					workItemId: "work",
					workItemVersion: 2,
					authorityKey: "deploy",
					action: "admission",
				},
				{
					workItemId: "work",
					workItemVersion: 2,
					authorityKey: "risk:high",
					action: "admission",
				},
			]),
		).toMatchObject({
			satisfiedAuthorities: ["deploy", "risk:high"],
			missingAuthorities: [],
			satisfied: true,
		});
		// Delegated authority covers only non-critical risk, never explicit authorities.
		expect(evaluateWorkAdmissionApprovals(item, [], true)).toEqual({
			requiredAuthorities: ["deploy", "risk:high"],
			satisfiedAuthorities: ["risk:high"],
			missingAuthorities: ["deploy"],
			satisfied: false,
		});
		expect(
			evaluateWorkAdmissionApprovals(
				{ ...item, riskLevel: "critical" as const },
				[],
				true,
			),
		).toMatchObject({
			missingAuthorities: ["deploy", "risk:critical"],
			satisfied: false,
		});
	});

	it("does not count same-day expired ISO reservations as active capacity", () => {
		const db = migrated();
		seedCore(db);
		seedTedi(db);
		db.exec(
			`UPDATE work_items SET disposition='accepted' WHERE id='work'; INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool','org','browser','capacity',2,strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours')); INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','browser',2,strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours')); INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('envelope','org','organization','org',200,60,'USD',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours')); INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'admission-1','org',id,version,admission_spec_revision,'tedi','tedi','admitted',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours') FROM work_items WHERE id='work'; INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'admission-2','org',id,version,admission_spec_revision,'tedi','tedi','admitted',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours') FROM work_items WHERE id='work'; INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('resource','org','admission-1','work','pool',1,'browser',2,'active',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')); INSERT INTO work_budget_reservations(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at) VALUES('budget-1','org','admission-1','work','envelope',1,60,'active',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')),('budget-2','org','admission-2','work','envelope',1,60,'active',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')); UPDATE work_resource_pools SET capacity=1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),version=2 WHERE id='pool'; UPDATE work_budget_envelopes SET limit_micros=60,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),version=2 WHERE id='envelope'`,
		);
		expect(
			db
				.prepare("SELECT capacity FROM work_resource_pools WHERE id='pool'")
				.get(),
		).toEqual({ capacity: 1 });
		expect(
			db
				.prepare(
					"SELECT limit_micros FROM work_budget_envelopes WHERE id='envelope'",
				)
				.get(),
		).toEqual({ limit_micros: 60 });
	});

	it("retains a terminal case's work links and refuses new ones", () => {
		const db = migrated();
		seedCore(db);
		db.exec(
			`INSERT INTO work_items(id,org_id,title,disposition,admission_spec_revision,created_at) VALUES('work2','org','Work 2','accepted','revision-2','2026-08-20T00:00:00.000Z'); INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES('case','org','project','Case','incident','investigating','system','tedix','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES('case-link','org','case','work','2026-08-20T00:00:00.000Z'); UPDATE work_cases SET stage='closed',closed_at='2026-08-20T01:00:00.000Z',updated_at='2026-08-20T01:00:00.000Z',version=2 WHERE id='case'`,
		);
		expectAbort(
			() =>
				db.exec(
					"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES('link','org','case','work2','2026-08-20T00:00:00.000Z')",
				),
			/closed case cannot accept work/,
		);
		expectAbort(
			() => db.exec("DELETE FROM work_case_items WHERE id='case-link'"),
			/retained/,
		);
	});

	it("linearizes approval decisions, forbids self approval, and retains immutable judgments", () => {
		const db = migrated();
		seedCore(db);
		db.exec(
			`UPDATE work_items SET disposition='accepted' WHERE id='work'; INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at) VALUES('proposal','org','work',1,'deploy','admission','{}','system','tedix','user','user','Need approval','2026-08-21T00:00:00.000Z','2026-08-20T00:00:00.000Z')`,
		);
		db.exec(
			`INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES('decision','proposal',2,'approved','user','user','Approved','2026-08-20T01:00:00.000Z')`,
		);
		expect(
			db
				.prepare(
					"SELECT status,version FROM work_approval_proposals WHERE id='proposal'",
				)
				.get(),
		).toEqual({ status: "approved", version: 2 });
		expectAbort(
			() =>
				db.exec(
					`INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES('loser','proposal',2,'rejected','user','user','No','2026-08-20T01:00:00.000Z')`,
				),
			/resolution race/,
		);
		expectAbort(
			() =>
				db.exec(
					"UPDATE work_approval_decisions SET rationale='changed' WHERE id='decision'",
				),
			/immutable/,
		);
		expectAbort(
			() =>
				db.exec(
					`INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at) VALUES('self','org','work',1,'other','admission','{}','user','user','user','user','Self','2026-08-21T00:00:00.000Z','2026-08-20T00:00:00.000Z')`,
				),
			/self approval/,
		);
		db.exec(
			`INSERT INTO work_project_health_judgments(id,org_id,project_id,status,summary,actor_type,actor_id,observed_at) VALUES('health','org','project','on_track','Healthy','user','user','2026-08-20T00:00:00.000Z')`,
		);
		expectAbort(
			() =>
				db.exec(
					"UPDATE work_project_health_judgments SET summary='forged' WHERE id='health'",
				),
			/immutable/,
		);
		expectAbort(
			() =>
				db.exec("DELETE FROM work_project_health_judgments WHERE id='health'"),
			/immutable/,
		);
	});

	it.each([
		"missing audit",
		"wrong human",
		"wrong tedi",
		"changed content",
		"stale version",
		"expired",
		"inactive tedi",
		"foreign tedi",
		"changed source",
	])("rejects forged migrated question delegation: %s", (invalid) => {
		const sqlite = migrated();
		seedCore(sqlite);
		if (invalid === "foreign tedi")
			sqlite.exec(
				"INSERT INTO organizations(id,name,slug) VALUES('foreign','Foreign','foreign')",
			);
		sqlite
			.prepare(
				"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('worker',?,'Worker','worker','active')",
			)
			.run(invalid === "foreign tedi" ? "foreign" : "org");
		sqlite.exec(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,expires_at,metadata) VALUES('request','org','work','question','Question','Answer?','system','tedix','user','user','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','{}')",
		);
		const audit = {
			delegation: {
				fromType: "user",
				fromId: invalid === "wrong human" ? "other" : "user",
				toTediId: invalid === "wrong tedi" ? "other" : "worker",
				delegatedAt:
					invalid === "expired"
						? "2026-08-20T03:00:00.000Z"
						: "2026-08-20T01:00:00.000Z",
			},
		};
		if (invalid === "inactive tedi")
			sqlite.exec("UPDATE tedis SET status='paused' WHERE id='worker'");
		const metadata =
			invalid === "missing audit"
				? {}
				: invalid === "changed source"
					? { ...audit, source: "forged" }
					: audit;
		expect(() =>
			sqlite
				.prepare(
					"UPDATE work_interactions SET target_type='tedi',target_id='worker',metadata=?,version=?,subject=? WHERE id='request'",
				)
				.run(
					JSON.stringify(metadata),
					invalid === "stale version" ? 1 : 2,
					invalid === "changed content" ? "Forged" : "Question",
				),
		).toThrow(/delegation|immutable/);
	});

	it("fences interaction responders, freezes content and permits only exact lifecycle transitions", () => {
		const db = migrated();
		seedCore(db);
		db.exec(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES('request','org','work','question','Question','Answer?','system','tedix','user','user','2026-08-20T00:00:00.000Z')`,
		);
		db.exec(
			`INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES('response','org','request',2,'fence-1','user','user','Answer','answer',1,'2026-08-20T01:00:00.000Z')`,
		);
		expect(
			db
				.prepare(
					"SELECT status,version,resolution_fence FROM work_interactions WHERE id='request'",
				)
				.get(),
		).toEqual({ status: "resolved", version: 2, resolution_fence: "fence-1" });
		expectAbort(
			() =>
				db.exec(
					`INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES('loser','org','request',2,'fence-2','user','user','Other','answer',1,'2026-08-20T01:00:00.000Z')`,
				),
			/resolution race|stale/,
		);
		expectAbort(
			() =>
				db.exec(
					"UPDATE work_interaction_responses SET body='forged' WHERE id='response'",
				),
			/immutable/,
		);
		db.exec(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at,expires_at) VALUES('frozen','org','work','question','Question','Answer?','system','tedix','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')`,
		);
		expectAbort(
			() =>
				db.exec(
					"UPDATE work_interactions SET subject='forged',status='cancelled',cancelled_at='2026-08-20T01:00:00.000Z',resolution_fence='fence',version=2 WHERE id='frozen'",
				),
			/immutable fields/,
		);
		expectAbort(
			() =>
				db.exec(
					"UPDATE work_interactions SET status='resolved',resolution_fence='fence',version=2 WHERE id='frozen'",
				),
			/transition/,
		);
		expectAbort(
			() =>
				db.exec(
					`INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES('wrong-kind','org','frozen',2,'fence','user','user','Update','coordination_update',1,'2026-08-20T01:00:00.000Z')`,
				),
			/kind does not match/,
		);
		db.exec(
			"UPDATE work_interactions SET status='cancelled',cancelled_at='2026-08-20T01:00:00.000Z',resolution_fence='fence',version=2 WHERE id='frozen'",
		);
		expectAbort(
			() =>
				db.exec(
					"UPDATE work_interactions SET status='open',version=3 WHERE id='frozen'",
				),
			/transition/,
		);
	});

	it("CAS-replaces admission specifications on both item version and revision", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		sqlite.exec(
			"INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool','org','browser','exclusive',1,'2026-08-20T00:00:00.000Z')",
		);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const before = sqlite
			.prepare(
				"SELECT version,admission_spec_revision AS revision FROM work_items WHERE id='work'",
			)
			.get() as { version: number; revision: string };
		const current = await replaceWorkAdmissionSpecification(db, {
			orgId: "org",
			workItemId: "work",
			expectedWorkItemVersion: before.version,
			expectedAdmissionSpecRevision: before.revision,
			specification: {
				resources: [{ resourceKey: "browser", quantity: 1 }],
				budget: { limitMicros: 100, reservationMicros: 20 },
			},
			now: "2026-08-20T01:00:00.000Z",
		});
		expect(current.workItemVersion).toBe(before.version + 1);
		expect(current.admissionSpecRevision).not.toBe(before.revision);
		await expect(
			replaceWorkAdmissionSpecification(db, {
				orgId: "org",
				workItemId: "work",
				expectedWorkItemVersion: before.version,
				expectedAdmissionSpecRevision: before.revision,
				specification: { resources: [], budget: null },
				now: "2026-08-20T01:00:01.000Z",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("rolls back the whole replacement when a resource pool belongs to another organization", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		seedAdmissionFacts(sqlite, { resources: 1 });
		sqlite.exec(`
			INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at)
			VALUES('old-budget','org','work_item','work',100,20,'USD','2026-08-20T00:00:00.000Z');
			INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at)
			VALUES('new-pool','org','new-valid','exclusive',1,'2026-08-20T00:00:00.000Z');
			INSERT INTO organizations(id,name,slug) VALUES('other','Other','other');
			INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at)
			VALUES('bad','other','unavailable','exclusive',1,'2026-08-20T00:00:00.000Z');
		`);
		const snapshot = () => ({
			item: sqlite.prepare("SELECT * FROM work_items WHERE id='work'").get(),
			resources: sqlite
				.prepare(
					"SELECT * FROM work_resource_requirements WHERE work_item_id='work' ORDER BY resource_key",
				)
				.all(),
			budget: sqlite
				.prepare("SELECT * FROM work_budget_envelopes WHERE scope_id='work'")
				.all(),
		});
		const before = snapshot();
		await expect(
			replaceWorkAdmissionSpecification(
				createDbQueryClient(createD1Facade(sqlite)),
				{
					orgId: "org",
					workItemId: "work",
					expectedWorkItemVersion: before.item!.version as number,
					expectedAdmissionSpecRevision: before.item!
						.admission_spec_revision as string,
					specification: {
						resources: [
							{ resourceKey: "new-valid", quantity: 1 },
							{ resourceKey: "unavailable", quantity: 1 },
						],
						budget: { limitMicros: 200, reservationMicros: 40 },
					},
					now: "2026-08-20T01:00:00.000Z",
				},
			),
		).rejects.toMatchObject({
			name: "WorkAdmissionSpecificationError",
			code: "NOT_ELIGIBLE",
			missingResourceKeys: ["unavailable"],
		});
		expect(snapshot()).toEqual(before);
	});

	it("enforces exact reservation tuples, capacity, CAS floors, and lifecycle coupling", () => {
		const db = migrated();
		seedCore(db);
		seedTedi(db);
		admitWithCapacity(db);
		expectAbort(
			() =>
				db.exec(
					"INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('released-at-birth','org','admission','work','pool',1,'browser',1,'released','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
				),
			/initial state/,
		);
		expectAbort(
			() =>
				db.exec(
					"INSERT INTO work_budget_reservations(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at) VALUES('consumed-at-birth','org','admission','work','envelope',1,60,'consumed','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
				),
			/initial state/,
		);
		expectAbort(
			() =>
				db.exec("UPDATE work_resource_pools SET capacity=1 WHERE id='pool'"),
			/scope\/version/,
		);
		expectAbort(
			() =>
				db.exec(
					"UPDATE work_resource_pools SET capacity=0,version=2 WHERE id='pool'",
				),
			/capacity/,
		);
		expectAbort(
			() =>
				db.exec(
					"UPDATE work_budget_envelopes SET limit_micros=50,version=2 WHERE id='envelope'",
				),
			/budget below commitments|CHECK constraint/,
		);
		db.exec(
			"INSERT INTO work_items(id,org_id,title,disposition,admission_spec_revision,created_at) VALUES('work2','org','Work 2','accepted','revision-2','2026-08-20T00:00:00.000Z'); INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work2','browser',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) VALUES('admission2','org','work2',1,'revision-2','tedi','tedi','admitted','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T00:00:00.000Z')",
		);
		expectAbort(
			() =>
				db.exec(
					"INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('rr2','org','admission2','work2','pool',1,'browser',1,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
				),
			/capacity exhausted/,
		);
		expectAbort(
			() =>
				db.exec(
					"INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('forged','org','admission','work2','pool',1,'browser',1,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
				),
			/does not match/,
		);
		db.exec(
			"INSERT INTO work_attempts(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES('attempt','admission','work','org','tedi','tedi','running',1,'2026-08-20T00:30:00.000Z','2026-08-20T00:30:00.000Z','2026-08-20T02:00:00.000Z'); UPDATE work_attempts SET heartbeat_at='2026-08-20T01:00:00.000Z',expires_at='2026-08-20T03:00:00.000Z',version=2 WHERE id='attempt'; UPDATE work_resource_reservations SET expires_at='2026-08-20T03:00:00.000Z',version=2 WHERE admission_id='admission'; UPDATE work_budget_reservations SET expires_at='2026-08-20T03:00:00.000Z',version=2 WHERE admission_id='admission'; UPDATE work_attempts SET runtime_state='finished',outcome='succeeded',finished_at='2026-08-20T01:30:00.000Z',version=3 WHERE id='attempt'; UPDATE work_resource_reservations SET state='released',settled_at='2026-08-20T01:30:00.000Z',version=3 WHERE admission_id='admission'; UPDATE work_budget_reservations SET state='consumed',consumed_micros=60,settled_at='2026-08-20T01:30:00.000Z',version=3 WHERE admission_id='admission'",
		);
		expect(
			db
				.prepare(
					"SELECT state FROM work_resource_reservations WHERE admission_id='admission'",
				)
				.get(),
		).toEqual({ state: "released" });
		expect(
			db
				.prepare(
					"SELECT state,consumed_micros FROM work_budget_reservations WHERE admission_id='admission'",
				)
				.get(),
		).toEqual({ state: "consumed", consumed_micros: 60 });
		expectAbort(
			() =>
				db.exec(
					"DELETE FROM work_budget_reservations WHERE admission_id='admission'",
				),
			/retained/,
		);
	});

	it("requires active executor/session receipts and time-windowed rejection keys", () => {
		const db = migrated();
		seedCore(db);
		seedTedi(db);
		db.exec(
			`UPDATE work_items SET disposition='accepted' WHERE id='work'; INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('agent','org','agent','Agent','api_key','binding','system','tedix'); INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES('session','org','agent','session-key','codex','1','openai','gpt','1','verified','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) SELECT 'external-admission','org',id,version,admission_spec_revision,'external_agent','agent','session','session-key','admitted','2026-08-20T00:00:00.000Z','2026-08-20T01:00:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id='work'; UPDATE external_agent_sessions SET status='ended',ended_at='2026-08-20T00:10:00.000Z' WHERE id='session'`,
		);
		expectAbort(
			() =>
				db.exec(
					`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) SELECT 'inactive','org',id,version,admission_spec_revision,'external_agent','agent','session','session-key','admitted','2026-08-20T00:20:00.000Z','2026-08-20T01:00:00.000Z','2026-08-20T00:20:00.000Z' FROM work_items WHERE id='work'`,
				),
			/inactive external/,
		);
		db.exec(
			`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,rejection_code,rejection_reason,rejection_key,decided_at,expires_at,created_at) SELECT 'reject-1','org',id,version,admission_spec_revision,'tedi','tedi','rejected','budget_blocked','No budget','window-1','2026-08-20T00:00:00.000Z','2026-08-20T00:01:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id='work'`,
		);
		expectAbort(
			() =>
				db.exec(
					`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,rejection_code,rejection_reason,rejection_key,decided_at,expires_at,created_at) SELECT 'reject-duplicate','org',id,version,admission_spec_revision,'tedi','tedi','rejected','budget_blocked','No budget','window-1','2026-08-20T00:00:30.000Z','2026-08-20T00:01:00.000Z','2026-08-20T00:00:30.000Z' FROM work_items WHERE id='work'`,
				),
			/UNIQUE/,
		);
		db.exec(
			`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,rejection_code,rejection_reason,rejection_key,decided_at,expires_at,created_at) SELECT 'reject-2','org',id,version,admission_spec_revision,'tedi','tedi','rejected','budget_blocked','No budget','window-2','2026-08-20T00:01:00.000Z','2026-08-20T00:02:00.000Z','2026-08-20T00:01:00.000Z' FROM work_items WHERE id='work'`,
		);
	});

	it("finds a Work Item's credit budgets through its parents, project, case and objective", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		seedTedi(sqlite);
		sqlite.exec(`
			INSERT INTO tedi_objectives(id,tedi_id,org_id,title,priority,created_at,accountable_owner_type,accountable_owner_id) VALUES('objective','tedi','org','Goal',1,'2026-08-20T00:00:00.000Z','tedi','tedi');
			INSERT INTO projects(id,org_id,key,name,created_at) VALUES('other-project','org','OTHER','Other','2026-08-20T00:00:00.000Z');
			INSERT INTO work_items(id,org_id,title,disposition,project_id,objective_id,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
			VALUES('parent','org','Parent','accepted','project','objective','hygiene','${LIVE_PURPOSE_EXCEPTION}','parent-revision','2026-08-20T00:00:00.000Z');
			INSERT INTO work_items(id,org_id,title,disposition,parent_work_item_id,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
			VALUES('child','org','Child','accepted','parent','hygiene','${LIVE_PURPOSE_EXCEPTION}','child-revision','2026-08-20T00:00:00.000Z');
			INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES('case','org','project','Case','incident','investigating','system','tedix','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z');
			INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES('case-link','org','case','parent','2026-08-20T00:00:00.000Z');
		`);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const budget = (
			scopeType: WorkBudgetScope,
			scopeId: string,
			currency = "credits",
		) =>
			createWorkBudgetEnvelope(db, {
				id: `${scopeType}-${scopeId}`,
				orgId: "org",
				scopeType,
				scopeId,
				limitMicros: 1_000_000,
				reservationMicros: 0,
				currency,
				now: "2026-08-20T00:00:00.000Z",
			});
		await budget("work_item", "child");
		await budget("work_item", "parent");
		await budget("project", "project");
		await budget("case", "case");
		await budget("objective", "objective");
		// Not this Work: another project. Not a credit budget: USD reservations.
		await budget("project", "other-project");
		await budget("organization", "org", "USD");
		const found = await getCreditBudgetsForWorkItem(db, {
			orgId: "org",
			workItemId: "child",
		});
		expect(found.map((b) => b.id).sort()).toEqual([
			"case-case",
			"objective-objective",
			"project-project",
			"work_item-child",
			"work_item-parent",
		]);
		// An agent session's Work is its one active Attempt's item, never a guess.
		// Credit budgets need no Attempt reservation; the USD budget would.
		sqlite.exec(
			"UPDATE work_budget_envelopes SET enabled=0, version=version+1 WHERE id='organization-org'",
		);
		sqlite.exec(
			"INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('agent','org','agent','Agent','api_key','binding','system','tedix'); INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES('session','org','agent','claude-code:session','claude-code','1','anthropic','claude','1','verified','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
		);
		const attempt = (id: string, item: string) => {
			const { version, revision } = sqlite
				.prepare(
					"SELECT version, admission_spec_revision AS revision FROM work_items WHERE id = ?",
				)
				.get(item) as { version: number; revision: string };
			sqlite
				.prepare(
					"INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) VALUES(?,'org',?,?,?,'external_agent','agent','session','claude-code:session','admitted','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T00:00:00.000Z')",
				)
				.run(`admission-${id}`, item, version, revision);
			sqlite
				.prepare(
					"INSERT INTO work_attempts(id,admission_id,work_item_id,org_id,attempt_number,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,started_at,heartbeat_at,expires_at) VALUES(?,?,?,'org',1,'external_agent','agent','session','claude-code:session','running','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
				)
				.run(id, `admission-${id}`, item);
		};
		expect(
			await findSessionWorkItem(db, { orgId: "org", sessionId: "session" }),
		).toBeNull();
		attempt("attempt-1", "child");
		expect(
			await findSessionWorkItem(db, { orgId: "org", sessionId: "session" }),
		).toBe("child");
		attempt("attempt-2", "parent");
		expect(
			await findSessionWorkItem(db, { orgId: "org", sessionId: "session" }),
		).toBeNull();
		sqlite.close();
	});

	it("holds new Attempts on a used-up stop credit budget until its limit is raised, telling owners once", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		sqlite.exec(`
			UPDATE organization_members SET role='owner';
			INSERT INTO work_items(id,org_id,title,disposition,project_id,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
			VALUES('spend','org','Spend','accepted','project','hygiene','${LIVE_PURPOSE_EXCEPTION}','spend-revision','2026-08-20T00:00:00.000Z');
		`);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const now = "2026-08-20T00:00:00.000Z";
		const envelope = await createWorkBudgetEnvelope(db, {
			id: "00000000-0000-4000-8000-00000000b0d6",
			orgId: "org",
			scopeType: "project",
			scopeId: "project",
			limitMicros: 2_000_000,
			reservationMicros: 0,
			currency: "credits",
			mode: "stop",
			now,
		});
		const state = async () =>
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "spend",
					derivedAt: now,
				})
			).state;
		expect(await state()).not.toBe("budget_blocked");
		const alert = {
			orgId: "org",
			envelopeId: envelope.id,
			limitMicros: 2_000_000,
			percent: 100 as const,
			spentMicros: 2_000_000,
			workItemId: "spend",
			now,
		};
		expect(await deliverCreditBudgetAlert(db, alert)).toBe(1);
		// The wallet's retry after a lost result adds no second card.
		expect(await deliverCreditBudgetAlert(db, alert)).toBe(1);
		const cards = sqlite
			.prepare(
				"SELECT target_id AS target, project_id AS project, work_item_id AS work, metadata FROM work_interactions WHERE json_extract(metadata,'$.envelopeId')='00000000-0000-4000-8000-00000000b0d6'",
			)
			.all() as Array<{
			target: string;
			project: string;
			work: string | null;
			metadata: string;
		}>;
		expect(cards).toHaveLength(1);
		// On the project: an ended Attempt or finished Work must not withdraw it.
		expect(cards[0]).toMatchObject({
			target: "user",
			project: "project",
			work: null,
		});
		const cardMetadata = JSON.parse(cards[0]!.metadata);
		expect(await creditBudgetCardCurrent(db, "org", cardMetadata)).toBe(true);
		expect(
			JSON.parse(cards[0]!.metadata).decisionDeck.options[0].effect,
		).toEqual({
			kind: "raise_budget_limit",
			envelopeId: "00000000-0000-4000-8000-00000000b0d6",
			expectedLimitMicros: 2_000_000,
			limitMicros: 4_000_000,
		});
		expect(await state()).toBe("budget_blocked");
		// An alert measured against an older limit tells nobody.
		const raised = await updateWorkBudgetEnvelope(db, {
			orgId: "org",
			envelopeId: envelope.id,
			// Recording the alert moved the version, as the raise effect rereads.
			expectedVersion: envelope.version + 1,
			limitMicros: 4_000_000,
			now,
		});
		expect(raised.alertedPercent).toBe(0);
		// The card for the old limit is now stale, so the Deck retires it.
		expect(await creditBudgetCardCurrent(db, "org", cardMetadata)).toBe(false);
		expect(await state()).not.toBe("budget_blocked");
		expect(await deliverCreditBudgetAlert(db, alert)).toBe(0);
		sqlite.close();
	});

	it("filters the project before bounding scheduler candidates and rejects ended external sessions", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		seedTedi(sqlite);
		sqlite.exec(
			`INSERT INTO projects(id,org_id,key,name,created_at) VALUES('night-project','org','NIGHT','Example night','2026-08-20T00:00:00.000Z'); UPDATE work_items SET disposition='accepted',priority_level='urgent' WHERE id='work'; INSERT INTO work_items(id,org_id,title,disposition,project_id,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('work2','org','Work 2','accepted','night-project','hygiene','${LIVE_PURPOSE_EXCEPTION}','revision-2','2026-08-20T00:00:00.000Z')`,
		);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const page = await listReadyWork(db, {
			orgId: "org",
			executorType: "tedi",
			executorId: "tedi",
			now: "2026-08-20T00:00:00.000Z",
			projectId: "night-project",
			candidateLimit: 1,
			limit: 1,
		});
		expect(page.evaluatedCandidates).toBe(1);
		expect(page.boundedCandidateLimit).toBe(1);
		expect(page.data.map((row) => row.workItem.id)).toEqual(["work2"]);
		for (let i = 0; i < 101; i++)
			sqlite
				.prepare(
					`INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES(?,'org',?,'accepted','hygiene','${LIVE_PURPOSE_EXCEPTION}',?,'2026-08-20T00:00:00.000Z')`,
				)
				.run(
					`bulk-${i.toString().padStart(3, "0")}`,
					`Bulk ${i}`,
					`bulk-revision-${i}`,
				);
		const bulk = await listReadyWork(db, {
			orgId: "org",
			executorType: "tedi",
			executorId: "tedi",
			now: "2026-08-20T00:00:00.000Z",
			candidateLimit: 150,
			limit: 150,
		});
		expect(bulk.evaluatedCandidates).toBe(103);
		expect(bulk.data).toHaveLength(103);
		sqlite.exec(
			`INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,status) VALUES('agent','org','agent','Agent','api_key','binding','system','tedix','active'); INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at,status,ended_at) VALUES('session','org','agent','session-key','codex','1','openai','gpt','1','verified','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z','ended','2026-08-20T00:01:00.000Z')`,
		);
		await expect(
			listReadyWork(db, {
				orgId: "org",
				executorType: "external_agent",
				executorId: "agent",
				executorSessionId: "session",
				externalSessionKey: "session-key",
				now: "2026-08-20T00:02:00.000Z",
			}),
		).rejects.toMatchObject({ code: "INVALID_PRINCIPAL" });
	});

	it("fails scheduler eligibility closed when dependency or budget facts truncate", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		seedTedi(sqlite);
		sqlite.exec("UPDATE work_items SET disposition='accepted' WHERE id='work'");
		const insertItem = sqlite.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,admission_spec_revision,created_at) VALUES(?,'org',?,'proposed',?,'2026-08-20T00:00:00.000Z')",
		);
		const insertBlocker = sqlite.prepare(
			"INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at) VALUES(?,'org',?,'work','blocks','2026-08-20T00:00:00.000Z')",
		);
		for (let index = 0; index < 11; index++) {
			const id = `blocker-${index.toString().padStart(2, "0")}`;
			insertItem.run(id, id, `revision-${index}`);
			insertBlocker.run(`relation-${index}`, id);
		}
		const result = await listReadyWork(
			createDbQueryClient(createD1Facade(sqlite)),
			{
				orgId: "org",
				executorType: "tedi",
				executorId: "tedi",
				now: "2026-08-20T01:00:00.000Z",
				candidateLimit: 1,
			},
		);
		expect(result.data).toEqual([]);
		expect(result.factsTruncated).toBe(true);
		expect(result.truncatedFacts).toEqual(["dependencies"]);
		expect(result.ineligibleByReason.dependencies_blocked).toBe(1);
		expect(result.graphTruncated).toBe(false);
		const budgetDb = migrated();
		seedCore(budgetDb);
		seedTedi(budgetDb);
		budgetDb.exec(
			"UPDATE work_items SET disposition='accepted' WHERE id='work'",
		);
		const insertBudgetCase = budgetDb.prepare(
				"INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES(?,'org','project',?,'incident','investigating','system','tedix','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
			),
			insertLink = budgetDb.prepare(
				"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES(?,'org',?,'work','2026-08-20T00:00:00.000Z')",
			),
			insertEnvelope = budgetDb.prepare(
				"INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES(?,'org','case',?,?,?, 'USD','2026-08-20T00:00:00.000Z')",
			);
		for (let index = 0; index < 5001; index++) {
			const id = `bounded-${index.toString().padStart(4, "0")}`;
			insertBudgetCase.run(id, id);
			insertLink.run(`link-${id}`, id);
			insertEnvelope.run(`envelope-${id}`, id, 10, 1);
		}
		const budgets = await listReadyWork(
			createDbQueryClient(createD1Facade(budgetDb)),
			{
				orgId: "org",
				executorType: "tedi",
				executorId: "tedi",
				now: "2026-08-20T01:00:00.000Z",
				candidateLimit: 1,
			},
		);
		expect(budgets.factsTruncated).toBe(true);
		expect(budgets.truncatedFacts).toEqual(["budgets", "cases"]);
		expect(budgets.data).toEqual([]);
		expect(budgets.ineligibleByReason.evaluation_required).toBe(1);
	});

	it("keeps expired operational purpose out of the scheduler queue and authoritative admission", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		seedTedi(sqlite);
		sqlite.exec(
			"UPDATE work_items SET disposition='accepted',work_class='hygiene',purpose_exception_expires_at='2026-08-20T00:30:00.000Z' WHERE id='work'",
		);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const result = await listReadyWork(db, {
			orgId: "org",
			executorType: "tedi",
			executorId: "tedi",
			now: "2026-08-20T01:00:00.000Z",
			candidateLimit: 1,
		});
		expect(result.data).toEqual([]);
		expect(result.evaluatedCandidates).toBe(0);
		const item = sqlite
			.prepare(
				"SELECT version,admission_spec_revision AS revision FROM work_items WHERE id='work'",
			)
			.get() as { version: number; revision: string };
		const admission = await evaluateAndRecordWorkAdmission(db, {
			id: "expired-purpose-admission",
			orgId: "org",
			workItemId: "work",
			expectedWorkItemVersion: item.version,
			expectedAdmissionSpecRevision: item.revision,
			executorType: "tedi",
			executorId: "tedi",
			leaseTtlMs: 60_000,
			now: "2026-08-20T01:00:00.000Z",
		});
		expect(admission).toMatchObject({
			decision: "rejected",
			rejectionCode: "purpose_blocked",
		});
	});

	it("admits at the exact authoritative fact caps and fails closed one fact past either cap", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		seedTedi(sqlite);
		sqlite.exec("UPDATE work_items SET disposition='accepted' WHERE id='work'");
		seedAdmissionFacts(sqlite, {
			resources: WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
			budgets: WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
		});
		const item = sqlite
			.prepare(
				"SELECT version,admission_spec_revision AS revision FROM work_items WHERE id='work'",
			)
			.get() as { version: number; revision: string };
		const db = createDbQueryClient(createD1Facade(sqlite));
		const admission = await evaluateAndRecordWorkAdmission(db, {
			id: "bounded-admission",
			orgId: "org",
			workItemId: "work",
			expectedWorkItemVersion: item.version,
			expectedAdmissionSpecRevision: item.revision,
			executorType: "tedi",
			executorId: "tedi",
			leaseTtlMs: 60000,
			now: "2026-08-20T01:00:00.000Z",
		});

		expect(admission.decision).toBe("admitted");
		expect(
			sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM work_resource_reservations WHERE admission_id='bounded-admission'",
				)
				.get(),
		).toEqual({ count: WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP });
		expect(
			sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM work_budget_reservations WHERE admission_id='bounded-admission'",
				)
				.get(),
		).toEqual({ count: WORK_ADMISSION_BUDGET_ENVELOPE_CAP });
		for (const [resources, budgets, triggerError] of [
			[
				WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP + 1,
				0,
				/resource requirement facts exceed admission cap/,
			],
			[
				0,
				WORK_ADMISSION_BUDGET_ENVELOPE_CAP + 1,
				/budget envelope facts exceed admission cap/,
			],
		] as const) {
			const sqlite = migrated();
			seedCore(sqlite);
			seedTedi(sqlite);
			sqlite.exec(
				"UPDATE work_items SET disposition='accepted' WHERE id='work'",
			);
			seedAdmissionFacts(sqlite, { resources, budgets });
			const item = sqlite
				.prepare(
					"SELECT version,admission_spec_revision AS revision FROM work_items WHERE id='work'",
				)
				.get() as { version: number; revision: string };
			const db = createDbQueryClient(createD1Facade(sqlite));
			const rejection = await evaluateAndRecordWorkAdmission(db, {
				id: "truncated-admission",
				orgId: "org",
				workItemId: "work",
				expectedWorkItemVersion: item.version,
				expectedAdmissionSpecRevision: item.revision,
				executorType: "tedi",
				executorId: "tedi",
				leaseTtlMs: 60000,
				now: "2026-08-20T01:00:00.000Z",
			});

			expect(rejection).toMatchObject({
				decision: "rejected",
				rejectionCode: "evaluation_required",
			});
			expect(
				sqlite
					.prepare(
						"SELECT COUNT(*) AS count FROM work_admissions WHERE decision='admitted'",
					)
					.get(),
			).toEqual({ count: 0 });
			expect(
				sqlite
					.prepare(
						"SELECT (SELECT COUNT(*) FROM work_resource_reservations) + (SELECT COUNT(*) FROM work_budget_reservations) AS count",
					)
					.get(),
			).toEqual({ count: 0 });
			expectAbort(
				() =>
					sqlite.exec(
						`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'direct-admission','org',id,version,admission_spec_revision,'tedi','tedi','admitted','2026-08-20T01:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T01:00:00.000Z' FROM work_items WHERE id='work'`,
					),
				triggerError,
			);
		}
	});

	it("uses indexed lookups for every heartbeat mutation on the migrated schema", async () => {
		const { sqlite, attempt } = await laneFixture();
		sqlite.exec(`
			INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at)
			VALUES('editor','org','editor','exclusive',1,'2026-08-20T00:00:00.000Z');
			INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at)
			VALUES('org','work','editor',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z');
			INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,reserved_at,expires_at)
			VALUES('rr-editor','org','admission','work','editor',1,'editor',1,'2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z');
		`);
		const facade = createD1Facade(sqlite);
		const prepared = vi.spyOn(facade, "prepare");
		await heartbeatWorkItemAttempt(createDbQueryClient(facade), {
			orgId: "org",
			workItemId: "work",
			attemptId: attempt.id,
			executor: { type: "tedi", id: "tedi" },
			heartbeatAt: "2026-08-20T00:30:00.000Z",
			leaseTtlMs: 60_000,
		});
		expect(
			sqlite
				.prepare(
					"SELECT id FROM work_resource_reservations WHERE expires_at='2026-08-20T00:31:00.000Z' ORDER BY id",
				)
				.all(),
		).toEqual([{ id: "rr-admission" }, { id: "rr-editor" }]);
		const updates = prepared.mock.calls.map(([query]) => query);
		expect(updates).toHaveLength(3);
		for (const query of updates) {
			const plan = sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all(...Array.from(query.matchAll(/\?/g), () => null));
			const details = plan.map((row) => row.detail).join("\n");
			expect(details).not.toMatch(/\bSCAN\b/);
			expect(details).toMatch(/SEARCH work_attempts USING INDEX .* \(id=\?\)/);
			if (query.startsWith('update "work_resource_reservations"'))
				expect(details).toContain(
					"uniq_work_resource_reservation_admission_key (admission_id=?)",
				);
			if (query.startsWith('update "work_budget_reservations"'))
				expect(details).toContain(
					"uniq_work_budget_reservation_admission_envelope (admission_id=?)",
				);
		}
		const before = sqlite
			.prepare("SELECT * FROM work_resource_reservations ORDER BY id")
			.all();
		for (const scope of [
			{ orgId: "other", workItemId: "work", executorId: "tedi" },
			{ orgId: "org", workItemId: "other", executorId: "tedi" },
			{ orgId: "org", workItemId: "work", executorId: "intruder" },
		]) {
			await expect(
				heartbeatWorkItemAttempt(createDbQueryClient(facade), {
					orgId: scope.orgId,
					workItemId: scope.workItemId,
					attemptId: attempt.id,
					executor: { type: "tedi", id: scope.executorId },
					heartbeatAt: "2026-08-20T00:30:30.000Z",
					leaseTtlMs: 60_000,
				}),
			).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
		}
		expect(
			sqlite
				.prepare("SELECT * FROM work_resource_reservations ORDER BY id")
				.all(),
		).toEqual(before);
	});

	it("counts an elapsed lease's consumed budget against the envelope and gives an uncommitted one back", async () => {
		// Drizzle strips table qualification from column refs inside a
		// single-table select, so a correlated `r.envelope_id = ${envelopes.id}`
		// silently compared `r.envelope_id` with `r.id` and every envelope
		// reported zero committed spend.
		const lease = () => {
			const sqlite = migrated();
			seedCore(sqlite);
			seedTedi(sqlite);
			admitWithCapacity(sqlite);
			sqlite.exec(
				"INSERT INTO work_attempts(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES('attempt','admission','work','org','tedi','tedi','running',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
			);
			const db = createDbQueryClient(createD1Facade(sqlite));
			const item = sqlite
				.prepare(
					"SELECT version,admission_spec_revision AS revision FROM work_items WHERE id='work'",
				)
				.get() as { version: number; revision: string };
			const evaluate = (id: string, now: string) =>
				evaluateAndRecordWorkAdmission(db, {
					id,
					orgId: "org",
					workItemId: "work",
					expectedWorkItemVersion: item.version,
					expectedAdmissionSpecRevision: item.revision,
					executorType: "tedi",
					executorId: "tedi",
					leaseTtlMs: 60000,
					now,
				});
			const reservation = () =>
				sqlite
					.prepare(
						"SELECT state, consumed_micros FROM work_budget_reservations WHERE id='br-admission'",
					)
					.get();
			return { db, evaluate, reservation };
		};

		// The run reports its spend, then its lease elapses without settlement.
		const spent = lease();
		await heartbeatWorkItemAttempt(spent.db, {
			orgId: "org",
			workItemId: "work",
			attemptId: "attempt",
			executor: { type: "tedi", id: "tedi" },
			heartbeatAt: "2026-08-20T00:30:00.000Z",
			leaseTtlMs: 3_600_000,
			costMicros: 60,
		});
		expect(
			await sweepElapsedWorkAttempts(spent.db, {
				now: "2026-08-20T02:00:00.000Z",
			}),
		).toMatchObject({ expired: 1 });
		expect(spent.reservation()).toEqual({
			state: "consumed",
			consumed_micros: 60,
		});
		// limit 100: consumed 60 + a new 60 reservation does not fit.
		expect(
			await spent.evaluate("blocked", "2026-08-20T02:00:00.000Z"),
		).toMatchObject({ decision: "rejected", rejectionCode: "budget_blocked" });
		const [envelope] = (
			await listWorkBudgetEnvelopes(spent.db, {
				orgId: "org",
				scopeType: "work_item",
				scopeId: "work",
				at: "2026-08-20T02:00:00.000Z",
			})
		).data;
		expect(envelope?.committedMicros).toBe(60);

		// The lease elapses at 02:00 with no cost ever reported.
		const idle = lease();
		expect(
			await idle.evaluate("held", "2026-08-20T01:00:00.000Z"),
		).toMatchObject({ decision: "rejected", rejectionCode: "already_running" });
		expect(
			await sweepElapsedWorkAttempts(idle.db, {
				now: "2026-08-20T03:00:00.000Z",
			}),
		).toMatchObject({ expired: 1 });
		expect(idle.reservation()).toEqual({
			state: "released",
			consumed_micros: null,
		});
		// limit 100, reservation 60: the item is admissible again.
		expect(
			await idle.evaluate("again", "2026-08-20T03:00:00.000Z"),
		).toMatchObject({ decision: "admitted" });
	});

	it("orders scheduler candidates by deadline and numeric priority, bounds edges, and scores actual cost", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		seedTedi(sqlite);
		sqlite.exec(
			`UPDATE work_items SET disposition='accepted',priority_level='urgent' WHERE id='work'; INSERT INTO work_items(id,org_id,title,disposition,priority_level,deadline,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('dated','org','Dated','accepted','low','2026-08-21T00:00:00.000Z','hygiene','${LIVE_PURPOSE_EXCEPTION}','dated-revision','2026-08-20T00:00:00.000Z'),('high','org','High','accepted','high',NULL,'hygiene','${LIVE_PURPOSE_EXCEPTION}','high-revision','2026-08-20T00:00:00.000Z'); INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('cheap','org','work_item','work',2000000,1000000,'USD','2026-08-20T00:00:00.000Z'),('expensive','org','work_item','high',3000000,2000000,'USD','2026-08-20T00:00:00.000Z')`,
		);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const bounded = await listReadyWork(db, {
			orgId: "org",
			executorType: "tedi",
			executorId: "tedi",
			now: "2026-08-20T00:00:00.000Z",
			candidateLimit: 1,
			limit: 1,
		});
		expect(bounded.data[0]?.workItem.id).toBe("work");
		sqlite.exec("UPDATE work_items SET deadline=NULL WHERE id='dated'");
		const ranked = await listReadyWork(db, {
			orgId: "org",
			executorType: "tedi",
			executorId: "tedi",
			now: "2026-08-20T00:00:00.000Z",
			candidateLimit: 3,
			limit: 3,
		});
		expect(ranked.data.map((row) => row.workItem.id)).toEqual([
			"work",
			"high",
			"dated",
		]);
		expect(
			ranked.data.find((row) => row.workItem.id === "work")?.factors.cost,
		).toBe(-1);
		expect(
			ranked.data.find((row) => row.workItem.id === "high")?.factors.cost,
		).toBe(-2);
		const capped = await listReadyWork(db, {
			orgId: "org",
			executorType: "tedi",
			executorId: "tedi",
			now: "2026-08-20T00:00:00.000Z",
			candidateLimit: 3,
			maxCostMicros: 1500000,
		});
		expect(capped.ineligibleByReason.cost_blocked).toBe(1);
		expect(capped.data.some((row) => row.workItem.id === "high")).toBe(false);
		sqlite.exec(
			"UPDATE work_items SET disposition='completed',completed_at='2026-08-20T01:00:00.000Z' WHERE id IN ('work','dated','high')",
		);
		for (let i = 0; i < 12; i++)
			sqlite
				.prepare(
					`INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES(?,'org',?,'accepted','hygiene','${LIVE_PURPOSE_EXCEPTION}',?,'2026-08-20T00:00:00.000Z')`,
				)
				.run(
					`node-${i.toString().padStart(2, "0")}`,
					`Node ${i}`,
					`revision-${i}`,
				);
		for (let i = 0; i < 12; i++)
			for (let j = 0; j < 12; j++)
				if (i !== j)
					sqlite
						.prepare(
							"INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at) VALUES(?,'org',?,?,'blocks','2026-08-20T00:00:00.000Z')",
						)
						.run(
							`edge-${i}-${j}`,
							`node-${i.toString().padStart(2, "0")}`,
							`node-${j.toString().padStart(2, "0")}`,
						);
		const graph = await listReadyWork(db, {
			orgId: "org",
			executorType: "tedi",
			executorId: "tedi",
			now: "2026-08-20T00:00:00.000Z",
			candidateLimit: 12,
		});
		expect(graph.graphTruncated).toBe(true);
	});

	it("stores only canonical admission approvals and expires a stale pending one before reproposal", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		sqlite.exec(
			`UPDATE work_items SET required_authorities='["deploy"]', risk_level='high', admission_spec_revision='revision-2', updated_at='2026-08-20T00:00:00.000Z', version=2 WHERE id='work'`,
		);
		const db = createDbQueryClient(createD1Facade(sqlite));
		await proposeWorkApproval(db, {
			id: "old",
			orgId: "org",
			workItemId: "work",
			workItemVersion: 2,
			authorityKey: "deploy",
			proposal: { revision: 1 },
			requesterType: "system",
			requesterId: "tedix",
			approverType: "user",
			approverId: "user",
			rationale: "Old",
			expiresAt: "2026-08-20T01:00:00.000Z",
			now: "2026-08-20T00:00:00.000Z",
		});
		const next = await proposeWorkApproval(db, {
			id: "new",
			orgId: "org",
			workItemId: "work",
			workItemVersion: 2,
			authorityKey: "deploy",
			proposal: { revision: 2 },
			requesterType: "system",
			requesterId: "tedix",
			approverType: "user",
			approverId: "user",
			rationale: "New",
			expiresAt: "2026-08-20T03:00:00.000Z",
			now: "2026-08-20T02:00:00.000Z",
		});
		expect(next.id).toBe("new");
		expect(
			sqlite
				.prepare(
					"SELECT status,resolved_at IS NOT NULL AS resolved,resolution_fence IS NOT NULL AS fenced FROM work_approval_proposals WHERE id='old'",
				)
				.get(),
		).toEqual({ status: "expired", resolved: 1, fenced: 1 });
		const base = {
			orgId: "org",
			workItemId: "work",
			workItemVersion: 2,
			proposal: { revision: 2 },
			requesterType: "system" as const,
			requesterId: "tedix",
			approverType: "user" as const,
			approverId: "user",
			rationale: "Review elevated-risk admission",
			expiresAt: "2026-08-20T03:00:00.000Z",
			now: "2026-08-20T00:00:00.000Z",
		};
		await expect(
			proposeWorkApproval(db, {
				...base,
				id: "malformed",
				authorityKey: "risk.high",
			}),
		).rejects.toMatchObject({ code: "NOT_ELIGIBLE" });
		const proposal = await proposeWorkApproval(db, {
			...base,
			id: "canonical",
			authorityKey: "risk:high",
		});
		expect(proposal).toMatchObject({
			action: "admission",
			authorityKey: "risk:high",
		});
	});

	it("atomically couples work-item budget envelope CAS to admission-spec revision", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const before = sqlite
			.prepare(
				"SELECT version,admission_spec_revision AS revision FROM work_items WHERE id='work'",
			)
			.get() as { version: number; revision: string };
		const created = await createWorkBudgetEnvelope(db, {
			id: "budget",
			orgId: "org",
			scopeType: "work_item",
			scopeId: "work",
			limitMicros: 100,
			reservationMicros: 10,
			now: "2026-08-20T01:00:00.000Z",
		});
		const afterCreate = sqlite
			.prepare(
				"SELECT version,admission_spec_revision AS revision FROM work_items WHERE id='work'",
			)
			.get() as { version: number; revision: string };
		expect(afterCreate.version).toBe(before.version + 1);
		expect(afterCreate.revision).not.toBe(before.revision);
		const updated = await updateWorkBudgetEnvelope(db, {
			orgId: "org",
			envelopeId: created.id,
			expectedVersion: created.version,
			limitMicros: 120,
			now: "2026-08-20T02:00:00.000Z",
		});
		expect(updated.version).toBe(2);
		const afterUpdate = sqlite
			.prepare(
				"SELECT version,admission_spec_revision AS revision FROM work_items WHERE id='work'",
			)
			.get() as { version: number; revision: string };
		expect(afterUpdate.version).toBe(afterCreate.version + 1);
		expect(afterUpdate.revision).not.toBe(afterCreate.revision);
		sqlite.exec(
			"CREATE TRIGGER reject_budget_spec_bump BEFORE UPDATE ON work_items BEGIN SELECT RAISE(ABORT,'reject bump'); END",
		);
		await expect(
			updateWorkBudgetEnvelope(db, {
				orgId: "org",
				envelopeId: created.id,
				expectedVersion: 2,
				limitMicros: 130,
				now: "2026-08-20T03:00:00.000Z",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			sqlite
				.prepare(
					"SELECT limit_micros,version FROM work_budget_envelopes WHERE id='budget'",
				)
				.get(),
		).toEqual({ limit_micros: 120, version: 2 });
	});

	it("revalidates expiry, resource pool, capabilities, and approvals at attempt start", async () => {
		const poolDb = migrated();
		seedCore(poolDb);
		seedTedi(poolDb);
		admitWithCapacity(poolDb);
		expectAbort(
			() =>
				poolDb.exec(
					"INSERT INTO work_attempts(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES('null-expiry','admission','work','org','tedi','tedi','running',1,'2026-08-20T00:30:00.000Z','2026-08-20T00:30:00.000Z',NULL)",
				),
			/active admission/,
		);
		poolDb.exec(
			"UPDATE work_resource_pools SET enabled=0,updated_at='2026-08-20T00:20:00.000Z',version=2 WHERE id='pool'",
		);
		expectAbort(
			() =>
				poolDb.exec(
					"INSERT INTO work_attempts(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES('revoked-pool','admission','work','org','tedi','tedi','running',1,'2026-08-20T00:30:00.000Z','2026-08-20T00:30:00.000Z','2026-08-20T02:00:00.000Z')",
				),
			/pool revoked/,
		);
		const capDb = migrated();
		seedCore(capDb);
		seedTedi(capDb);
		capDb.exec(
			`UPDATE work_items SET required_capabilities='["browser"]',admission_spec_revision='cap-revision',updated_at='2026-08-20T00:00:00.000Z',version=2 WHERE id='work'; INSERT INTO org_capabilities(id,organization_id,name,slug,pace_layer,status,created_at) VALUES('cap','org','Browser','browser','record','active','2026-08-20T00:00:00.000Z'); INSERT INTO capability_links(id,capability_id,organization_id,entity_kind,entity_id,created_at) VALUES('link','cap','org','tedi','tedi','2026-08-20T00:00:00.000Z')`,
		);
		admitWithCapacity(capDb);
		capDb.exec(
			"UPDATE org_capabilities SET status='archived',archived_at='2026-08-20T00:20:00.000Z' WHERE id='cap'",
		);
		expectAbort(
			() =>
				capDb.exec(
					"INSERT INTO work_attempts(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES('revoked-cap','admission','work','org','tedi','tedi','running',1,'2026-08-20T00:30:00.000Z','2026-08-20T00:30:00.000Z','2026-08-20T02:00:00.000Z')",
				),
			/capability revoked/,
		);
		const approvalDb = migrated();
		seedCore(approvalDb);
		seedTedi(approvalDb);
		approvalDb.exec(
			`UPDATE work_items SET required_authorities='["deploy"]',admission_spec_revision='approval-revision',updated_at='2026-08-20T00:00:00.000Z',version=2 WHERE id='work'; INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at) VALUES('approval','org','work',2,'deploy','admission','{}','system','tedix','user','user','Approved','2026-08-20T00:20:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES('decision','approval',2,'approved','user','user','Approved','2026-08-20T00:10:00.000Z')`,
		);
		admitWithCapacity(approvalDb);
		expectAbort(
			() =>
				approvalDb.exec(
					"INSERT INTO work_attempts(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES('expired-approval','admission','work','org','tedi','tedi','running',1,'2026-08-20T00:30:00.000Z','2026-08-20T00:30:00.000Z','2026-08-20T02:00:00.000Z')",
				),
			/approval expired/,
		);
	});

	it("releases only the losing admission after a real two-start active-slot collision", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		seedTedi(sqlite);
		sqlite.exec(
			`UPDATE work_items SET disposition='accepted' WHERE id='work'; INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool','org','browser','capacity',2,'2026-08-20T00:00:00.000Z'); INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','browser',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('envelope','org','work_item','work',120,60,'USD','2026-08-20T00:00:00.000Z'); INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'winner-admission','org',id,version,admission_spec_revision,'tedi','tedi','admitted','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id='work'; INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'loser-admission','org',id,version,admission_spec_revision,'tedi','tedi','admitted','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id='work'; INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('winner-resource','org','winner-admission','work','pool',1,'browser',1,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z'),('loser-resource','org','loser-admission','work','pool',1,'browser',1,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z'); INSERT INTO work_budget_reservations(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at) VALUES('winner-budget','org','winner-admission','work','envelope',1,60,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z'),('loser-budget','org','loser-admission','work','envelope',1,60,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')`,
		);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const winner = await startWorkItemAttempt(db, {
			priceRunnerSample: async () => null,
			orgId: "org",
			workItemId: "work",
			admissionId: "winner-admission",
			executor: { type: "tedi", id: "tedi" },
			expiresAt: "2026-08-20T02:00:00.000Z",
			startedAt: "2026-08-20T00:30:00.000Z",
		});
		await expect(
			startWorkItemAttempt(db, {
				priceRunnerSample: async () => null,
				orgId: "org",
				workItemId: "work",
				admissionId: "loser-admission",
				executor: { type: "tedi", id: "tedi" },
				expiresAt: "2026-08-20T02:00:00.000Z",
				startedAt: "2026-08-20T00:30:00.000Z",
			}),
		).rejects.toMatchObject({ code: "NOT_READY" });
		expect(
			sqlite
				.prepare("SELECT admission_id,runtime_state FROM work_attempts")
				.all(),
		).toEqual([{ admission_id: "winner-admission", runtime_state: "running" }]);
		expect(
			sqlite
				.prepare(
					"SELECT admission_id,state FROM work_resource_reservations ORDER BY admission_id",
				)
				.all(),
		).toEqual([
			{ admission_id: "loser-admission", state: "released" },
			{ admission_id: "winner-admission", state: "active" },
		]);
		expect(
			sqlite
				.prepare(
					"SELECT admission_id,state FROM work_budget_reservations ORDER BY admission_id",
				)
				.all(),
		).toEqual([
			{ admission_id: "loser-admission", state: "released" },
			{ admission_id: "winner-admission", state: "active" },
		]);
		expect(winner.attempt.admissionId).toBe("winner-admission");
	});
});

it("records a Work owner's review wake for a human ask without changing its decision", async () => {
	const sqlite = migrated();
	seedCore(sqlite);
	seedTedi(sqlite);
	sqlite.exec(
		"UPDATE work_items SET disposition='accepted',accountable_owner_type='tedi',accountable_owner_id='tedi' WHERE id='work'",
	);
	sqlite.exec("UPDATE tedis SET status='active' WHERE id='tedi'");
	const db = createDbQueryClient(createD1Facade(sqlite));
	const ask = await createWorkInteraction(db, {
		id: "human-ask",
		orgId: "org",
		workItemId: "work",
		kind: "question",
		subject: "Review the hold",
		prompt: "A person must change the hold.",
		creator: { type: "user", id: "user" },
		targetType: "user",
		targetId: "user",
		metadata: { reason: "Execution remains held" },
		now: "2026-08-20T00:00:00.000Z",
	});
	const now = "2026-08-24T00:00:00.000Z";
	expect(
		(await listDueWorkInteractionReviews(db, now)).map((row) => row.id),
	).toEqual([ask.id]);
	const before = sqlite
		.prepare("SELECT * FROM work_interactions WHERE id=?")
		.get(ask.id)!;
	await recordWorkInteractionReviewWake(db, ask, now, "owner-review-run");
	expect(
		await listDueWorkInteractionReviews(db, "2026-08-24T00:02:00.000Z"),
	).toEqual([]);
	const after = sqlite
		.prepare("SELECT * FROM work_interactions WHERE id=?")
		.get(ask.id)!;
	expect({ ...after, metadata: before.metadata }).toEqual(before);
	expect(JSON.parse(String(after.metadata))).toEqual({
		...ask.metadata,
		followThrough: { reviewWakeVersion: 1, reviewRunId: "owner-review-run" },
	});
	expect(
		sqlite
			.prepare("SELECT count(*) AS n FROM work_interaction_responses")
			.get(),
	).toEqual({ n: 0 });
	for (const change of [
		"target_id='other'",
		"version=version+1",
		"status='resolved'",
		"prompt='changed'",
	])
		expectAbort(
			() =>
				sqlite.exec(
					`UPDATE work_interactions SET ${change},metadata=json_set(metadata,'$.followThrough.reviewRunId','forged') WHERE id='human-ask'`,
				),
			/interaction/,
		);
	expectAbort(
		() =>
			sqlite.exec(
				"UPDATE work_interactions SET metadata=json_set(metadata,'$.reason','changed','$.followThrough.reviewRunId','forged') WHERE id='human-ask'",
			),
		/interaction/,
	);
	sqlite.close();
});

it("guards owner follow-through on a human ask with migrated D1 triggers", async () => {
	const sqlite = migrated();
	seedCore(sqlite);
	seedTedi(sqlite);
	sqlite.exec("UPDATE work_items SET disposition='accepted' WHERE id='work'");
	const db = createDbQueryClient(createD1Facade(sqlite));
	await createWorkInteraction(db, {
		id: "ask",
		orgId: "org",
		workItemId: "work",
		kind: "question",
		subject: "Fictional review",
		prompt: "Original question or update",
		creator: { type: "tedi", id: "tedi" },
		targetType: "user",
		targetId: "user",
		now: "2026-08-20T22:00:00.000Z",
	});
	const reviewed = await reviewWorkInteraction(db, {
		orgId: "org",
		interactionId: "ask",
		expectedVersion: 1,
		actor: { type: "tedi", id: "tedi" },
		action: "reask",
		note: "The source still needs a date.",
		now: "2026-08-24T08:00:00.000Z",
	});
	expect(reviewed.version).toBe(2);
	expect(reviewed.prompt).toBe("Original question or update");
	expectAbort(
		() =>
			sqlite.exec(
				"UPDATE work_interactions SET creator_id='someone-else',metadata=json_set(metadata,'$.followThrough.note','forged') WHERE id='ask'",
			),
		/immutable/,
	);
	expectAbort(
		() =>
			sqlite.exec(
				"UPDATE work_interactions SET status='resolved',version=3,resolved_at='2026-08-24T08:01:00.000Z',resolution_fence='forged',metadata=json_set(metadata,'$.followThrough.note','forged') WHERE id='ask'",
			),
		/maintenance transition/,
	);
	expectAbort(
		() =>
			sqlite.exec(
				"UPDATE work_interactions SET metadata=json_set(metadata,'$.unrelated','forged') WHERE id='ask'",
			),
		/delegation/,
	);
	await respondToWorkInteraction(db, {
		id: "answer",
		orgId: "org",
		interactionId: "ask",
		expectedVersion: 2,
		responder: { type: "user", id: "user" },
		responseKind: "answer",
		body: "Monday",
		resolvesRequest: true,
		now: "2026-08-24T08:02:00.000Z",
	});
	sqlite.exec(
		"INSERT INTO tedi_runtime_events(id,organization_id,tedi_id,kind,run_id,runtime_backend,created_at) VALUES ('action','org','tedi','tool.completed','follow-up','cloudflare-agents','2026-08-24T08:03:00.000Z')",
	);
	const receipt = await reviewWorkInteraction(db, {
		orgId: "org",
		interactionId: "ask",
		expectedVersion: 3,
		actor: { type: "tedi", id: "tedi" },
		action: "continued",
		responseId: "answer",
		evidenceId: "action",
		note: "Updated the review date and checked it.",
		now: "2026-08-24T08:04:00.000Z",
	});
	expect(receipt.metadata.followThrough).toMatchObject({
		receipt: { responseId: "answer", evidenceId: "action" },
	});
});

it("returns the current decision when the same interaction review races or is retried", async () => {
	const sqlite = migrated();
	seedCore(sqlite);
	seedTedi(sqlite);
	sqlite.exec("UPDATE work_items SET disposition='accepted' WHERE id='work'");
	const db = createDbQueryClient(createD1Facade(sqlite));
	await createWorkInteraction(db, {
		id: "review-race",
		orgId: "org",
		workItemId: "work",
		kind: "question",
		subject: "Review the handoff",
		prompt: "Is this still needed?",
		creator: { type: "tedi", id: "tedi" },
		targetType: "user",
		targetId: "user",
		now: "2026-08-20T22:00:00.000Z",
	});
	const review = {
		orgId: "org",
		interactionId: "review-race",
		expectedVersion: 1,
		actor: { type: "tedi" as const, id: "tedi" },
		action: "close" as const,
		note: "The handoff is no longer needed.",
		now: "2026-08-24T08:00:00.000Z",
	};
	const [first, concurrentRetry] = await Promise.all([
		reviewWorkInteraction(db, review),
		reviewWorkInteraction(db, review),
	]);
	expect(first).toMatchObject({ status: "cancelled", version: 2 });
	expect(concurrentRetry).toEqual(first);
	await expect(
		reviewWorkInteraction(db, { ...review, note: "A different decision." }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	await createWorkInteraction(db, {
		id: "reask-retry",
		orgId: "org",
		workItemId: "work",
		kind: "question",
		subject: "Review the request",
		prompt: "Is this still needed?",
		creator: { type: "tedi", id: "tedi" },
		targetType: "user",
		targetId: "user",
		now: "2026-08-20T22:00:00.000Z",
	});
	const reask = {
		...review,
		interactionId: "reask-retry",
		action: "reask" as const,
		note: "Please confirm the handoff.",
	};
	const reasked = await reviewWorkInteraction(db, reask);
	expect(await reviewWorkInteraction(db, reask)).toEqual(reasked);
	sqlite.close();
});

async function laneFixture(onPrepare?: (query: string) => void) {
	const sqlite = migrated();
	seedCore(sqlite);
	seedTedi(sqlite);
	sqlite.exec(
		"UPDATE work_items SET accountable_owner_type='user',accountable_owner_id='user',source_session_key='codex:lead' WHERE id='work'; UPDATE tedis SET status='active' WHERE id='tedi'",
	);
	admitWithCapacity(sqlite);
	const db = createDbQueryClient(createD1Facade(sqlite, { onPrepare }));
	const { attempt } = await startWorkItemAttempt(db, {
		priceRunnerSample: async () => null,
		orgId: "org",
		workItemId: "work",
		executor: { type: "tedi", id: "tedi" },
		admissionId: "admission",
		startedAt: "2026-08-20T00:10:00.000Z",
		expiresAt: "2026-08-20T02:00:00.000Z",
	});
	// Historical asks stay actionable after settlement stops creating them.
	const seedAsk = async () => {
		const interactionId = "historical-ask";
		await createWorkInteraction(db, {
			id: interactionId,
			orgId: "org",
			workItemId: "work",
			kind: "question",
			subject: "Confirm the address and send the reply",
			prompt: "Draft prepared: /docs/example-reply",
			creator: { type: "tedi", id: "tedi" },
			targetType: "user",
			targetId: "user",
			metadata: {
				laneHandoff: {
					key: "confirm",
					nextClick: "Confirm the address and send the reply",
					requestId: "historical-ledger",
				},
			},
			reviewAfterDays: 7,
			now: "2026-08-20T00:20:00.000Z",
		});
		sqlite.exec(
			"INSERT INTO agent_session_requests(id,organization_id,user_id,harness,session_key,kind,text,status,evidence,source_at,source_key,status_changed_at) VALUES('historical-ledger','org','user','codex','lead','ask','Review','waiting_on_user','/work/interactions/historical-ask','2026-08-20T00:20:00.000Z','historical','2026-08-20T00:20:00.000Z')",
		);
		return { interactionId };
	};
	return { sqlite, db, attempt, seedAsk };
}

describe("lane human handoffs with production triggers", () => {
	it("nudges only after 24h, once per morning per ask, and asks its owner to review after seven days", async () => {
		const { db, seedAsk } = await laneFixture();
		await seedAsk();
		expect(await nudgeLaneHandoffs(db, "2026-08-20T08:00:00.000Z")).toBe(0);
		expect(await nudgeLaneHandoffs(db, "2026-08-21T07:59:00.000Z")).toBe(0);
		expect(await nudgeLaneHandoffs(db, "2026-08-21T08:00:00.000Z")).toBe(1);
		expect(await nudgeLaneHandoffs(db, "2026-08-21T10:00:00.000Z")).toBe(0);
		expect(await nudgeLaneHandoffs(db, "2026-08-22T08:00:00.000Z")).toBe(1);
		expect(await nudgeLaneHandoffs(db, "2026-08-27T08:00:00.000Z")).toBe(0);
		expect(
			await listDueWorkInteractionReviews(db, "2026-08-26T08:00:00.000Z"),
		).toHaveLength(0);
		expect(
			await listDueWorkInteractionReviews(db, "2026-08-27T08:00:00.000Z"),
		).toHaveLength(1);
	});
	it("snoozes for exactly one day, then Done resolves the ask and ledger with the response fence", async () => {
		const { db, sqlite, seedAsk } = await laneFixture();
		const { interactionId } = await seedAsk();
		await respondToWorkInteraction(db, {
			id: "snooze",
			orgId: "org",
			interactionId: interactionId!,
			expectedVersion: 1,
			responder: { type: "user", id: "user" },
			responseKind: "answer",
			body: "Snoozed",
			resolvesRequest: false,
			metadata: { laneAction: "snooze" },
			now: "2026-08-21T08:00:00.000Z",
		});
		expect(await nudgeLaneHandoffs(db, "2026-08-21T08:02:00.000Z")).toBe(0);
		expect(
			(
				await listWorkInteractionInbox(db, {
					orgId: "org",
					targetType: "user",
					targetId: "user",
					observedAt: "2026-08-21T09:00:00.000Z",
				})
			).data,
		).toHaveLength(0);
		expect(await nudgeLaneHandoffs(db, "2026-08-22T08:00:00.000Z")).toBe(1);
		await expect(
			respondToWorkInteraction(db, {
				id: "stale",
				orgId: "org",
				interactionId: interactionId!,
				expectedVersion: 1,
				responder: { type: "user", id: "user" },
				responseKind: "answer",
				body: "Done",
				resolvesRequest: true,
				metadata: { laneAction: "done" },
				now: "2026-08-22T08:01:00.000Z",
			}),
		).rejects.toThrow();
		await respondToWorkInteraction(db, {
			id: "done",
			orgId: "org",
			interactionId: interactionId!,
			expectedVersion: 2,
			responder: { type: "user", id: "user" },
			responseKind: "answer",
			body: "Done",
			resolvesRequest: true,
			metadata: { laneAction: "done" },
			now: "2026-08-22T08:02:00.000Z",
		});
		expect(
			sqlite
				.prepare("SELECT status FROM work_interactions WHERE id=?")
				.get(interactionId!)!.status,
		).toBe("resolved");
		expect(
			sqlite.prepare("SELECT status FROM agent_session_requests").get()!.status,
		).toBe("done");
		expect(await nudgeLaneHandoffs(db, "2026-08-23T08:00:00.000Z")).toBe(0);
	});
});

it("withdraws the linked waiting ledger row when the original owner closes an obsolete ask", async () => {
	const { db, sqlite, seedAsk } = await laneFixture();
	const { interactionId } = await seedAsk();
	await reviewWorkInteraction(db, {
		orgId: "org",
		interactionId: interactionId!,
		expectedVersion: 1,
		actor: { type: "tedi", id: "tedi" },
		action: "close",
		note: "The draft is no longer relevant",
		now: "2026-08-27T08:00:00.000Z",
	});
	expect(
		sqlite.prepare("SELECT status FROM agent_session_requests").get()!.status,
	).toBe("cancelled");
	expect(await nudgeLaneHandoffs(db, "2026-08-28T08:00:00.000Z")).toBe(0);
});

it("replays concurrent interaction creates without overwriting a later answer", async () => {
	const sqlite = migrated();
	seedCore(sqlite);
	seedTedi(sqlite);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const params = {
		id: "deterministic-ask",
		orgId: "org",
		workItemId: "work",
		kind: "question" as const,
		subject: "Review the source",
		prompt: "Original question",
		creator: { type: "tedi" as const, id: "tedi" },
		targetType: "user" as const,
		targetId: "user",
		now: "2026-08-20T12:00:00.000Z",
	};
	const [first, replay] = await Promise.all([
		createWorkInteraction(db, params),
		createWorkInteraction(db, params),
	]);
	expect(replay).toEqual(first);
	await respondToWorkInteraction(db, {
		id: "answer",
		orgId: "org",
		interactionId: params.id,
		expectedVersion: 1,
		responder: { type: "user", id: "user" },
		responseKind: "answer",
		body: "Reviewed",
		resolvesRequest: true,
		now: "2026-08-20T13:00:00.000Z",
	});
	const before = sqlite.prepare("SELECT * FROM work_interactions").get();
	const retried = await createWorkInteraction(db, {
		...params,
		prompt: "Stale retry must not replace the question",
		metadata: { retry: true },
		now: "2026-08-20T14:00:00.000Z",
	});
	expect(retried).toMatchObject({ status: "resolved", version: 2 });
	expect(sqlite.prepare("SELECT * FROM work_interactions").all()).toEqual([
		before,
	]);
	expect(
		sqlite.prepare("SELECT id,body FROM work_interaction_responses").all(),
	).toEqual([{ id: "answer", body: "Reviewed" }]);
	await expect(
		createWorkInteraction(db, {
			...params,
			creator: { type: "system", id: "tedix" },
		}),
	).rejects.toThrow("CONFLICT");
});

it("does not treat another organization's interaction ID as a replay or suppress insert guards", async () => {
	const sqlite = migrated();
	seedCore(sqlite);
	const db = createDbQueryClient(createD1Facade(sqlite));
	sqlite.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('foreign','Foreign','foreign');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('foreign-project','foreign','foreign','Foreign','2026-08-20T00:00:00.000Z');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('foreign-member','foreign','user','user','user@example.com','active');
	`);
	const params = {
		id: "shared-id",
		orgId: "org",
		projectId: "project",
		kind: "coordination" as const,
		subject: "Update",
		prompt: "Original",
		creator: { type: "system" as const, id: "tedix" },
		targetType: "user" as const,
		targetId: "user",
		now: "2026-08-20T12:00:00.000Z",
	};
	await createWorkInteraction(db, params);
	await expect(
		createWorkInteraction(db, {
			...params,
			orgId: "foreign",
			projectId: "foreign-project",
		}),
	).rejects.toThrow();
	sqlite.exec(
		"CREATE TRIGGER reject_interaction BEFORE INSERT ON work_interactions BEGIN SELECT RAISE(ABORT,'insert rejected'); END",
	);
	await expect(
		createWorkInteraction(db, { ...params, id: "new-id" }),
	).rejects.toThrow();
	expect(
		sqlite.prepare("SELECT id,org_id FROM work_interactions").all(),
	).toEqual([{ id: "shared-id", org_id: "org" }]);
});

describe("atomic admission and Attempt start", () => {
	async function prepared(id = "start", budgetLimit = 100) {
		const sqlite = migrated();
		seedCore(sqlite);
		seedTedi(sqlite);
		sqlite.exec(`
			UPDATE work_items SET disposition='accepted',max_attempts=1 WHERE id='work';
			INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool','org','browser','exclusive',1,'2026-08-20T00:00:00.000Z');
			INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','browser',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z');
			INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('budget','org','work_item','work',${budgetLimit},60,'USD','2026-08-20T00:00:00.000Z');
		`);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const batch = vi.spyOn(db, "batch");
		const params = {
			id,
			orgId: "org",
			workItemId: "work",
			expectedWorkItemVersion: 1,
			expectedAdmissionSpecRevision: "revision-1",
			executorType: "tedi" as const,
			executorId: "tedi",
			leaseTtlMs: 60000,
			now: "2026-08-20T01:00:00.000Z",
		};
		const admission = await prepareWorkAdmission(db, params);
		const start = (
			plan = admission,
			startedAt = params.now,
			expiresAt = plan.expiresAt,
		) =>
			startWorkItemAttempt(db, {
				priceRunnerSample: async () => null,
				orgId: "org",
				workItemId: "work",
				admissionId: plan.id,
				admission: plan,
				executor: { type: "tedi", id: "tedi" },
				expiresAt,
				startedAt,
			});
		return { sqlite, db, batch, params, admission, start };
	}

	it.each(["abandoned", "started"])(
		"exposes resource claims before writes and releases only unused holds (%s)",
		async (state) => {
			const { sqlite, db, params, admission, start } = await prepared();
			const resourceHolds = sqlite.prepare(
				"SELECT state FROM work_resource_reservations",
			);
			const budgetHolds = sqlite.prepare(
				"SELECT state FROM work_budget_reservations",
			);
			expect(admission.resourceClaims).toEqual([
				{ poolId: "pool", resourceKey: "browser", quantity: 1, capacity: 1 },
			]);
			expect(resourceHolds.all()).toEqual([]);
			expect(budgetHolds.all()).toEqual([]);

			if (state === "started") await start();
			else await evaluateAndRecordWorkAdmission(db, params);
			await releaseWorkAdmissionHolds(db, {
				orgId: params.orgId,
				admissionId: admission.id,
				now: params.now,
			});

			const holds = [{ state: state === "started" ? "active" : "released" }];
			expect(resourceHolds.all()).toEqual(holds);
			expect(budgetHolds.all()).toEqual(holds);
		},
	);

	it("admits and starts snake_case required capabilities through a kebab-case org slug", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		seedTedi(sqlite);
		sqlite.exec(`
			UPDATE work_items SET disposition='accepted',required_capabilities='["ci_run_read"]',admission_spec_revision='revision-2',version=2 WHERE id='work';
			INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool','org','browser','exclusive',1,'2026-08-20T00:00:00.000Z');
			INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','browser',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z');
			INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('budget','org','work_item','work',100,60,'USD','2026-08-20T00:00:00.000Z');
		`);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const params = {
			id: "slug",
			orgId: "org",
			workItemId: "work",
			expectedWorkItemVersion: 2,
			expectedAdmissionSpecRevision: "revision-2",
			executorType: "tedi" as const,
			executorId: "tedi",
			leaseTtlMs: 60000,
			now: "2026-08-20T01:00:00.000Z",
		};
		try {
			expect((await previewWorkAdmission(db, params)).rejection?.code).toBe(
				"capability_blocked",
			);
			sqlite.exec(
				"INSERT INTO org_capabilities(id,organization_id,name,slug,pace_layer,status,created_at) VALUES('cap','org','CI run read','ci-run-read','record','active','2026-08-20T00:00:00.000Z'); INSERT INTO capability_links(id,capability_id,organization_id,entity_kind,entity_id,created_at) VALUES('link','cap','org','tedi','tedi','2026-08-20T00:00:00.000Z')",
			);
			expect(
				(await previewWorkAdmission(db, params)).rejection,
			).toBeUndefined();
			const admission = await prepareWorkAdmission(db, params);
			const started = await startWorkItemAttempt(db, {
				priceRunnerSample: async () => null,
				orgId: "org",
				workItemId: "work",
				admissionId: admission.id,
				admission,
				executor: { type: "tedi", id: "tedi" },
				expiresAt: admission.expiresAt,
				startedAt: params.now,
			});
			expect(started.attempt.runtimeState).toBe("running");
		} finally {
			sqlite.close();
		}
	});

	it("shared approval policy keeps runtime and Work receipts separate and fences a changed policy", async () => {
		const f = await prepared();
		try {
			await createOsApprovalRule(f.db, {
				id: "named",
				organizationId: "org",
				subject: "both",
				actionKind: "*",
				riskLevel: null,
				decision: "require_approval",
				authorityKey: "safety",
				approverType: "user",
				approverId: "user",
				createdByKind: "user",
				createdById: "user",
			});
			await expect(f.start()).rejects.toThrow();
			expect(f.sqlite.prepare("SELECT id FROM work_attempts").all()).toEqual(
				[],
			);
			const policy = await getOrganizationApprovalPolicy(f.db, "org");
			const authorityKey = requiredWorkAdmissionAuthorities(
				{ requiredAuthorities: [], riskLevel: "low" },
				policy,
			)[0]!;
			const blocked = await previewWorkAdmission(f.db, f.params);
			expect(blocked.rejection?.code).toBe("approval_blocked");
			const runtimeDb = createDbClient(createD1Facade(f.sqlite));
			await createApprovalRequest(runtimeDb, {
				id: "runtime",
				orgId: "org",
				tediId: "tedi",
				actionType: "test",
				description: "A fictional action",
				payload: { riskTier: "low" },
				createdAt: "2026-08-20T01:00:00.000Z",
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
			expect(
				await resolveApprovalRequest(runtimeDb, "runtime", {
					status: "approved",
					resolvedBy: "policy",
				}),
			).toBeUndefined();
			expect(
				(
					await resolveApprovalRequest(runtimeDb, "runtime", {
						status: "approved",
						resolvedBy: "user:user",
						policyDecider: { type: "user", id: "user" },
					})
				)?.status,
			).toBe("approved");
			expect((await previewWorkAdmission(f.db, f.params)).rejection?.code).toBe(
				"approval_blocked",
			);
			await expect(
				proposeWorkApproval(f.db, {
					id: "wrong",
					orgId: "org",
					workItemId: "work",
					workItemVersion: 1,
					authorityKey,
					proposal: {},
					requesterType: "tedi",
					requesterId: "tedi",
					approverType: "tedi",
					approverId: "tedi",
					rationale: "review",
					expiresAt: "2026-08-20T02:00:00.000Z",
					now: f.params.now,
				}),
			).rejects.toThrow(/named approver/);
			const proposal = await proposeWorkApproval(f.db, {
				id: "named-proposal",
				orgId: "org",
				workItemId: "work",
				workItemVersion: 1,
				authorityKey,
				proposal: {},
				requesterType: "tedi",
				requesterId: "tedi",
				approverType: "user",
				approverId: "user",
				rationale: "review",
				expiresAt: "2026-08-20T02:00:00.000Z",
				now: f.params.now,
			});
			await decideWorkApproval(f.db, {
				id: "named-decision",
				orgId: "org",
				proposalId: proposal.id,
				expectedVersion: proposal.version,
				decision: "approved",
				deciderType: "user",
				deciderId: "user",
				rationale: "reviewed",
				now: f.params.now,
			});
			expect(
				(await previewWorkAdmission(f.db, f.params)).rejection,
			).toBeUndefined();
			const admission = await prepareWorkAdmission(f.db, f.params);
			await setOsApprovalRuleEnabled(
				f.db,
				{ organizationId: "org", ruleId: "named" },
				false,
			);
			await setOsApprovalRuleEnabled(
				f.db,
				{ organizationId: "org", ruleId: "named" },
				true,
			);
			await expect(f.start(admission)).rejects.toThrow();
			expect((await previewWorkAdmission(f.db, f.params)).rejection?.code).toBe(
				"approval_blocked",
			);
			const currentKey = requiredWorkAdmissionAuthorities(
				{ requiredAuthorities: [], riskLevel: "medium" },
				await getOrganizationApprovalPolicy(f.db, "org"),
			)[0]!;
			const current = await proposeWorkApproval(f.db, {
				id: "current-proposal",
				orgId: "org",
				workItemId: "work",
				workItemVersion: 1,
				authorityKey: currentKey,
				proposal: {},
				requesterType: "tedi",
				requesterId: "tedi",
				approverType: "user",
				approverId: "user",
				rationale: "review",
				expiresAt: "2026-08-20T02:00:00.000Z",
				now: f.params.now,
			});
			await decideWorkApproval(f.db, {
				id: "current-decision",
				orgId: "org",
				proposalId: current.id,
				expectedVersion: current.version,
				decision: "approved",
				deciderType: "user",
				deciderId: "user",
				rationale: "reviewed",
				now: f.params.now,
			});
			const ready = await prepareWorkAdmission(f.db, f.params);
			expect((await f.start(ready)).attempt.runtimeState).toBe("running");
		} finally {
			f.sqlite.close();
		}
	});

	it("runtime named votes are independent, conjunctive and invalidated by a new policy revision", async () => {
		const f = await prepared();
		try {
			f.sqlite.exec(
				"INSERT INTO users(id,email) VALUES('second','second@example.com'); INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('second-member','org','second','second','second@example.com','active')",
			);
			for (const approverId of ["user", "second"])
				await createOsApprovalRule(f.db, {
					id: approverId,
					organizationId: "org",
					subject: "both",
					actionKind: "*",
					decision: "require_approval",
					authorityKey: "safety",
					approverType: "user",
					approverId,
					createdByKind: "user",
					createdById: "user",
				});
			const db = createDbClient(createD1Facade(f.sqlite));
			await createApprovalRequest(db, {
				id: "votes",
				orgId: "org",
				tediId: "tedi",
				actionType: "test",
				description: "A fictional action",
				payload: { riskTier: "low" },
				createdAt: f.params.now,
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
			const decide = (id: string, type: "user" | "tedi" = "user") =>
				resolveApprovalRequest(db, "votes", {
					status: "approved",
					resolvedBy: `${type}:${id}`,
					policyDecider: { type, id },
				});
			expect(await decide("tedi", "tedi")).toBeUndefined();
			expect((await decide("user"))?.status).toBe("pending");
			expect((await decide("user"))?.status).toBe("pending");
			await setOsApprovalRuleEnabled(
				f.db,
				{ organizationId: "org", ruleId: "user" },
				true,
			);
			expect((await decide("second"))?.status).toBe("pending");
			expect((await decide("user"))?.status).toBe("approved");
		} finally {
			f.sqlite.close();
		}
	});

	it("scheduler reads, readiness and admission honor an exhausted Attempt cap and an owner grant", async () => {
		const f = await prepared("start", 200);
		try {
			const { attempt } = await f.start();
			await settleWorkItemAttempt(f.db, {
				orgId: "org",
				workItemId: "work",
				attemptId: attempt.id,
				executor: { type: "tedi", id: "tedi" },
				outcome: "failed",
				settledAt: "2026-08-20T01:00:10.000Z",
			});
			const now = "2026-08-20T01:01:00.000Z";
			const readiness = () =>
				deriveWorkItemReadiness(f.db, {
					orgId: "org",
					workItemId: "work",
					derivedAt: now,
					budgetAdmissible: true,
					resourcesAvailable: true,
				});
			const params = { ...f.params, id: "retry", now };
			const queue = () => listReadyWork(f.db, params);
			const clusters = () => listReadyWorkExecutionClusters(f.db, params);
			const preview = await previewWorkAdmission(f.db, params);
			expect(preview.rejection).toMatchObject({ code: "evaluation_required" });
			expect(preview.rejection!.reason).toContain(
				"Attempt retry limit (1) exhausted",
			);
			expect(preview.rejection!.reason).toContain("work attempt-grant work");
			expect(await readiness()).toMatchObject({
				ready: false,
				reasons: [
					{ code: preview.rejection!.code, detail: preview.rejection!.reason },
				],
			});
			const projection = await listWorkItemReadinessProjection(f.db, {
				orgId: "org",
				observedAt: now,
			});
			expect(projection.data[0]!.readiness).toMatchObject({
				ready: false,
				attemptLimitReached: true,
				reasons: [{ detail: preview.rejection!.reason }],
			});
			const hold = {
				ineligibleByReason: { evaluation_required: 1 },
				attemptLimitBlockers: [
					{ workItemId: "work", detail: preview.rejection!.reason },
				],
			};
			expect(await queue()).toMatchObject({ ...hold, data: [] });
			expect(await clusters()).toMatchObject({ ...hold, clusters: [] });
			await expect(prepareWorkAdmission(f.db, params)).rejects.toMatchObject({
				rejectionCode: "evaluation_required",
			});
			await grantLaneAttempt(f.db, {
				orgId: "org",
				workItemId: "work",
				attemptId: attempt.id,
				expectedWorkItemVersion: 1,
				actor: { type: "user", id: "user" },
				reason: "Retry after fixing the failure",
				now,
			});
			expect(await readiness()).toMatchObject({ ready: true });
			expect(await queue()).toMatchObject({
				data: [{ workItem: { id: "work" } }],
				ineligibleByReason: { evaluation_required: 0 },
				attemptLimitBlockers: [],
			});
			expect(await clusters()).toMatchObject({
				clusters: [{ items: [{ workItem: { id: "work" } }] }],
				ineligibleByReason: { evaluation_required: 0 },
				attemptLimitBlockers: [],
			});
			expect(
				(await previewWorkAdmission(f.db, params)).rejection,
			).toBeUndefined();
			const next = await prepareWorkAdmission(f.db, params);
			expect((await f.start(next, now)).attempt.attemptNumber).toBe(2);
		} finally {
			f.sqlite.close();
		}
	});

	it("writes once with one expiry and refuses a competing start without orphan records", async () => {
		const f = await prepared();
		try {
			const competitor = await prepareWorkAdmission(f.db, {
				...f.params,
				id: "competing",
			});
			expect(f.batch).not.toHaveBeenCalled();
			expect(f.sqlite.prepare("SELECT id FROM work_admissions").all()).toEqual(
				[],
			);
			const { attempt } = await f.start(
				f.admission,
				f.params.now,
				"2026-08-20T02:00:00.000Z",
			);
			expect(f.batch).toHaveBeenCalledTimes(1);
			expect(attempt.expiresAt).toBe(f.admission.expiresAt);
			for (const table of [
				"work_admissions",
				"work_resource_reservations",
				"work_budget_reservations",
			])
				expect(
					f.sqlite.prepare(`SELECT expires_at FROM ${table}`).all(),
				).toEqual([{ expires_at: attempt.expiresAt }]);
			await expect(f.start(competitor)).rejects.toMatchObject({
				rejectionCode: "already_running",
			});
			expect(f.sqlite.prepare("SELECT id FROM work_admissions").all()).toEqual([
				{ id: "start" },
			]);
			expect(
				f.sqlite
					.prepare("SELECT admission_id FROM work_resource_reservations")
					.all(),
			).toEqual([{ admission_id: "start" }]);
			expect(
				f.sqlite
					.prepare("SELECT admission_id FROM work_budget_reservations")
					.all(),
			).toEqual([{ admission_id: "start" }]);
		} finally {
			f.sqlite.close();
		}
	});

	it.each([
		["specification", "stale_specification"],
		["attempt cap", "stale_specification"],
		["resource", "resource_blocked"],
		["budget", "budget_blocked"],
	])(
		"rolls back the complete start after a changed %s",
		async (gate, rejectionCode) => {
			const f = await prepared();
			try {
				if (gate === "specification")
					f.sqlite.exec("UPDATE work_items SET version=2 WHERE id='work'");
				if (gate === "attempt cap")
					f.sqlite.exec("UPDATE work_items SET max_attempts=0 WHERE id='work'");
				if (gate === "resource")
					f.sqlite.exec(
						"UPDATE work_resource_pools SET enabled=0,version=version+1 WHERE id='pool'",
					);
				if (gate === "budget")
					f.sqlite.exec(
						"UPDATE work_budget_envelopes SET limit_micros=0,reservation_micros=0,version=version+1 WHERE id='budget'",
					);
				await expect(f.start()).rejects.toMatchObject({ rejectionCode });
				for (const table of [
					"work_admissions",
					"work_attempts",
					"work_resource_reservations",
					"work_budget_reservations",
					"work_events",
				])
					expect(
						f.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get(),
					).toEqual({ n: 0 });
				expect(f.batch).toHaveBeenCalledTimes(1);
			} finally {
				f.sqlite.close();
			}
		},
	);
});

it("urgent priority preserves a dispatch hold and cannot satisfy admission approval", async () => {
	const sqlite = migrated();
	try {
		seedCore(sqlite);
		const executor = seedCodexSession(sqlite);
		sqlite.exec(
			`UPDATE work_items SET disposition='accepted', executor_type='external_agent', executor_id='codex', dispatch_state='held', metadata='{"laneDispatch":{"reason":"review_required"}}', required_authorities='["human:consent"]', admission_spec_revision='priority-test', version=2 WHERE id='work'`,
		);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const now = "2026-08-20T01:00:00.000Z";
		const item = await updateWorkItemSpecification(db, {
			orgId: "org",
			workItemId: "work",
			actor: { type: "user", id: "user" },
			priority: "urgent",
			updatedAt: now,
		});
		expect(item.dispatchState).toBe("held");
		expect(item.metadata?.laneDispatch).toEqual({ reason: "review_required" });
		expect(
			(
				await listWorkItemsPage(db, {
					orgId: "org",
					disposition: "accepted",
					dispatchReadyOnly: true,
					now,
				})
			).data,
		).toEqual([]);
		expect(
			(
				await listReadyWork(db, {
					orgId: "org",
					...executor,
					now,
				})
			).data,
		).toEqual([]);
		const admission = await evaluateAndRecordWorkAdmission(db, {
			id: "urgent-admission",
			orgId: "org",
			workItemId: item.id,
			expectedWorkItemVersion: item.version,
			expectedAdmissionSpecRevision: item.admissionSpecRevision,
			...executor,
			leaseTtlMs: 60_000,
			now,
		});
		expect(admission.rejectionCode).toBe("approval_blocked");
		const event = sqlite
			.prepare(
				"SELECT actor_type, actor_id, payload FROM work_events WHERE work_item_id='work' AND event_type='work.specification_updated'",
			)
			.get()!;
		expect(event.actor_type).toBe("user");
		expect(event.actor_id).toBe("user");
		expect(JSON.parse(String(event.payload)).priority).toEqual({
			from: "normal",
			to: "urgent",
		});
	} finally {
		sqlite.close();
	}
});
