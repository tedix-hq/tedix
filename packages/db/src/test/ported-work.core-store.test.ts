import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import {
	AppendOnlyApprovalRecordConflictError,
	buildInsertApprovalExecutionReceiptStatement,
	declareApprovalDependency,
	invalidateApprovalDependency,
	listApprovalDependencyEvents,
	listApprovalExecutionReceipts,
	listApprovalSimulations,
	recordApprovalExecutionReceipt,
	recordApprovalSimulation,
} from "../queries/approval-simulations";
import {
	acquireCalendarCoordinatorLease,
	createCalendarCoordinator,
	disableCalendarCoordinator,
	getCalendarCoordinator,
	getCalendarCoordinatorForSubscription,
	getCalendarCoordinatorPlan,
	listCalendarCoordinators,
	listCalendarCoordinatorMirrors,
	putCalendarCoordinatorMirror,
	putCalendarCoordinatorMutation,
	releaseCalendarCoordinatorLease,
	renewCalendarCoordinatorLease,
	saveCalendarCoordinatorPlan,
	updateCalendarCoordinator,
} from "../queries/calendar-coordinator";
import {
	findStoredOldCommits,
	hasCommitAliases,
	readCommitAliasCountPage,
	type CountLocation,
} from "../queries/commit-alias-counts";
import {
	readCommitAliasReplacements,
	rewriteCommitAliasBatch,
} from "../queries/commit-alias-rewrites";
import { auditEvents } from "../schema/audit-events";
import { calendarCoordinatorConfigurations } from "../schema/calendar-coordinator";
import { gitCommitAliases } from "../schema/git-commit-aliases";
import { kernelRequests } from "../schema/kernel-requests";
import { organizations } from "../schema/organizations";
import { osWorkspaces } from "../schema/os-workspaces";
import { tedis } from "../schema/tedis";
import { tediApprovalRequests } from "../schema/approvals";
import { workAttempts, workItems } from "../schema/work-items";
import { workAdmissions } from "../schema/work-factory";
import type { DbClient } from "../client";
import { createMigratedStore } from "./migrated-stores";

const now = "2026-11-28T00:00:00.000Z";

async function seedOrganization(db: DbClient, id: string) {
	await db.insert(coreTable(db, organizations)).values({
		id,
		name: id,
		slug: id,
	});
}

const COUNT_LOCATIONS: CountLocation[] = [
	"work_attempts.metadata",
	"work_items.metadata",
	"kernel_requests.snapshot",
	"external_agent_attributions.target_id",
	"external_agent_review_evidence",
	"learning_interaction_events.metadata",
	"work_interactions.metadata",
	"work_item_comments.metadata",
	"work_interaction_card_revisions.proposal",
];

for (const store of ["d1", "postgres"] as const)
	describe(`ported work queries on ${store}`, () => {
		let db: DbClient;
		let engine:
			| { query: (sql: string, params: unknown[]) => Promise<unknown> }
			| undefined;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			const fixture = await createMigratedStore(store);
			db = fixture.db;
			engine = fixture.engine as typeof engine;
			close = fixture.close;
		}, 120000);
		afterAll(async () => {
			await close?.();
		});

		describe("approval-simulations", () => {
			beforeAll(async () => {
				await seedOrganization(db, "ap-org");
				await db.insert(coreTable(db, tedis)).values({
					id: "55555555-5555-4555-8555-555555555555",
					organizationId: "ap-org",
					name: "Sim",
					slug: "ap-tedi",
				});
				const requests = coreTable(db, tediApprovalRequests);
				await db.insert(requests).values([
					{
						id: "ap-req-1",
						tediId: "55555555-5555-4555-8555-555555555555",
						orgId: "ap-org",
						actionType: "test.action",
						description: "pending",
						payload: {},
						status: "pending",
						createdAt: now,
						expiresAt: "2027-01-01T00:00:00.000Z",
					},
					{
						id: "ap-req-2",
						tediId: "55555555-5555-4555-8555-555555555555",
						orgId: "ap-org",
						actionType: "test.action",
						description: "approved",
						payload: {},
						status: "approved",
						createdAt: now,
						expiresAt: "2027-01-01T00:00:00.000Z",
					},
				]);
			});

			it("records simulations, dependencies and receipts append-only", async () => {
				const simulation = await recordApprovalSimulation(db, {
					id: "ap-sim-1",
					organizationId: "ap-org",
					approvalRequestId: "ap-req-1",
					simulatorId: "simulator",
					simulatorVersion: "1",
					canonicalInputHash: "input-hash",
					recordHash: "sim-hash",
					baselineEvidenceRefs: [],
					predictedResult: { ok: true },
					assumptions: [],
					confidence: 0.5,
					createdAt: now,
				});
				expect(simulation.evidenceKind).toBe("simulation");
				expect(
					await listApprovalSimulations(db, {
						organizationId: "ap-org",
						approvalRequestId: "ap-req-1",
					}),
				).toHaveLength(1);

				const declared = await declareApprovalDependency(db, {
					id: "ap-dep-1",
					organizationId: "ap-org",
					dependentApprovalRequestId: "ap-req-2",
					prerequisiteApprovalRequestId: "ap-req-1",
					simulationId: "ap-sim-1",
					dependencyKind: "hard",
					recordHash: "dep-hash",
					createdAt: now,
				});
				expect(declared.eventType).toBe("declared");

				const simulation2 = await recordApprovalSimulation(db, {
					id: "ap-sim-2",
					organizationId: "ap-org",
					approvalRequestId: "ap-req-2",
					simulatorId: "simulator",
					simulatorVersion: "1",
					canonicalInputHash: "input-hash-2",
					recordHash: "sim-hash-2",
					baselineEvidenceRefs: [],
					predictedResult: { ok: true },
					assumptions: [],
					confidence: 0.5,
					createdAt: now,
				});
				await expect(
					declareApprovalDependency(db, {
						id: "ap-dep-cycle",
						organizationId: "ap-org",
						dependentApprovalRequestId: "ap-req-1",
						prerequisiteApprovalRequestId: "ap-req-2",
						simulationId: simulation2.id,
						dependencyKind: "hard",
						recordHash: "cycle-hash",
						createdAt: now,
					}),
				).rejects.toThrow(/cycle/i);

				const invalidated = await invalidateApprovalDependency(db, {
					id: "ap-dep-inv-1",
					organizationId: "ap-org",
					dependentApprovalRequestId: "ap-req-2",
					declarationEventId: declared.id,
					reason: "prerequisite changed",
					recordHash: "inv-hash",
					createdAt: now,
				});
				expect(invalidated.eventType).toBe("invalidated");
				const replay = await invalidateApprovalDependency(db, {
					id: "ap-dep-inv-2",
					organizationId: "ap-org",
					dependentApprovalRequestId: "ap-req-2",
					declarationEventId: declared.id,
					reason: "prerequisite changed",
					recordHash: "inv-hash",
					createdAt: now,
				});
				expect(replay.id).toBe(invalidated.id);
				await expect(
					invalidateApprovalDependency(db, {
						id: "ap-dep-inv-3",
						organizationId: "ap-org",
						dependentApprovalRequestId: "ap-req-2",
						declarationEventId: declared.id,
						reason: "different",
						recordHash: "other-hash",
						createdAt: now,
					}),
				).rejects.toBeInstanceOf(AppendOnlyApprovalRecordConflictError);
				expect(
					await listApprovalDependencyEvents(db, {
						organizationId: "ap-org",
						dependentApprovalRequestId: "ap-req-2",
					}),
				).toHaveLength(2);

				const receipt = await recordApprovalExecutionReceipt(db, {
					id: "ap-rcpt-1",
					organizationId: "ap-org",
					approvalRequestId: "ap-req-2",
					idempotencyKey: "exec-1",
					canonicalInputHash: "exec-input",
					recordHash: "exec-hash",
					baselineFenceOutcome: "matched",
					outcome: "succeeded",
					observedResult: { done: true },
					providerReceiptRefs: [],
					executedAt: now,
					createdAt: now,
				});
				expect(receipt.outcome).toBe("succeeded");
				const receiptReplay = await recordApprovalExecutionReceipt(db, {
					id: "ap-rcpt-2",
					organizationId: "ap-org",
					approvalRequestId: "ap-req-2",
					idempotencyKey: "exec-1",
					canonicalInputHash: "exec-input",
					recordHash: "exec-hash",
					baselineFenceOutcome: "matched",
					outcome: "succeeded",
					observedResult: { done: true },
					providerReceiptRefs: [],
					executedAt: now,
					createdAt: now,
				});
				expect(receiptReplay.id).toBe(receipt.id);
				expect(
					await listApprovalExecutionReceipts(db, {
						organizationId: "ap-org",
						approvalRequestId: "ap-req-2",
					}),
				).toHaveLength(1);
			});

			it("buildInsertApprovalExecutionReceiptStatement fences on approved status", async () => {
				const base = {
					organizationId: "ap-org",
					idempotencyKey: "batched-1",
					canonicalInputHash: "batched-input",
					recordHash: "batched-hash",
					baselineFenceOutcome: "not_checked" as const,
					outcome: "succeeded" as const,
					observedResult: { ok: true },
					providerReceiptRefs: [],
					executedAt: now,
					createdAt: now,
				};
				const inserted = await buildInsertApprovalExecutionReceiptStatement(
					db,
					{ ...base, id: "ap-rcpt-b1", approvalRequestId: "ap-req-2" },
				);
				expect(inserted).toHaveLength(1);
				await expect(
					buildInsertApprovalExecutionReceiptStatement(db, {
						...base,
						id: "ap-rcpt-b2",
						approvalRequestId: "ap-req-1",
						idempotencyKey: "batched-2",
					}),
				).rejects.toThrow();
			});
		});

		describe("calendar-coordinator", () => {
			const scope = { organizationId: "cc-org", configurationId: "cc-cfg" };
			const t0 = Date.now();
			beforeAll(async () => {
				await seedOrganization(db, "cc-org");
				await db.insert(coreTable(db, osWorkspaces)).values({
					id: "cc-ws",
					organizationId: "cc-org",
					name: "Workspace",
					createdByKind: "user",
					createdById: "user-1",
				});
				await createCalendarCoordinator(db, {
					id: "cc-cfg",
					organizationId: "cc-org",
					workspaceId: "cc-ws",
					ownerUserId: "user-1",
					revision: 1,
					mode: "active",
					configuration: JSON.stringify({ subscriptionIds: ["sub-1"] }),
					ownershipSeed: "seed",
					updatedAt: now,
				});
			});

			it("leases, ledgers and fences coordinator writes", async () => {
				expect((await getCalendarCoordinator(db, scope))?.id).toBe("cc-cfg");
				expect(
					await listCalendarCoordinators(db, "cc-org", "cc-ws"),
				).toHaveLength(1);

				const lease = await acquireCalendarCoordinatorLease(
					db,
					scope,
					1,
					"lease-1",
					t0,
				);
				expect(lease?.leaseId).toBe("lease-1");
				expect(lease?.fence).toBe(1);

				const mutation = {
					id: "cc-mut-1",
					organizationId: "cc-org",
					configurationId: "cc-cfg",
					planId: "cc-plan-1",
					actionId: "action-1",
					state: "intent" as const,
					mutation: JSON.stringify({ move: true }),
					updatedAt: now,
				};
				expect(
					await putCalendarCoordinatorMutation(
						db,
						scope,
						"lease-1",
						1,
						mutation,
						t0,
					),
				).toHaveLength(1);
				expect(
					await putCalendarCoordinatorMutation(
						db,
						scope,
						"lease-1",
						99,
						{ ...mutation, id: "cc-mut-2", actionId: "action-2" },
						t0,
					),
				).toHaveLength(0);

				expect(
					await putCalendarCoordinatorMirror(
						db,
						scope,
						"lease-1",
						1,
						{
							id: "cc-mir-1",
							organizationId: "cc-org",
							configurationId: "cc-cfg",
							sourceKey: "src",
							destinationKey: "dst",
							mirror: JSON.stringify({ ok: true }),
						},
						t0,
					),
				).toHaveLength(1);
				expect(await listCalendarCoordinatorMirrors(db, scope)).toHaveLength(1);

				expect(
					(await getCalendarCoordinatorForSubscription(db, "cc-org", "sub-1"))
						?.id,
				).toBe("cc-cfg");
				expect(
					await getCalendarCoordinatorForSubscription(
						db,
						"cc-org",
						"sub-other",
					),
				).toBeUndefined();

				expect(
					await renewCalendarCoordinatorLease(db, scope, 1, "lease-1", 1, t0),
				).toBeDefined();
				expect(
					await renewCalendarCoordinatorLease(db, scope, 1, "lease-1", 99, t0),
				).toBeUndefined();

				expect(
					await releaseCalendarCoordinatorLease(
						db,
						scope,
						"lease-1",
						1,
						"receipt-1",
						true,
					),
				).toMatchObject({ lastReceipt: "receipt-1" });

				expect(
					await updateCalendarCoordinator(db, scope, 1, {
						configuration: JSON.stringify({ subscriptionIds: ["sub-2"] }),
						mode: "active",
					}),
				).toMatchObject({ revision: 2 });
				expect(
					await disableCalendarCoordinator(db, scope, 2, "{}"),
				).toMatchObject({ mode: "preview", revision: 3 });
			});

			it("stores and reads coordinator plans", async () => {
				await saveCalendarCoordinatorPlan(db, {
					id: "cc-plan-1",
					organizationId: "cc-org",
					configurationId: "cc-cfg",
					configurationRevision: 3,
					plan: JSON.stringify({ steps: [] }),
					createdAt: now,
				});
				expect(
					(await getCalendarCoordinatorPlan(db, scope, "cc-plan-1"))?.id,
				).toBe("cc-plan-1");
			});
		});

		describe("commit-aliases", () => {
			const oldSha = "a1".repeat(20);
			const midSha = "b2".repeat(20);
			const newSha = "c3".repeat(20);
			const storedSha = "d4".repeat(20);
			const snapNew = "77".repeat(20);
			const cycA = "e5".repeat(20);
			const cycB = "f6".repeat(20);
			const attemptBefore = JSON.stringify({ sha: oldSha });
			const attemptAfter = JSON.stringify({ sha: newSha });
			const itemBefore = JSON.stringify({ repositoryObserver: 1, sha: midSha });
			const itemAfter = JSON.stringify({ repositoryObserver: 1, sha: newSha });
			const snapshotBefore = JSON.stringify({ commit: storedSha });
			const snapshotAfter = JSON.stringify({ commit: snapNew });
			beforeAll(async () => {
				await seedOrganization(db, "ca2-org");
				await db.insert(coreTable(db, tedis)).values({
					id: "ca2-tedi",
					organizationId: "ca2-org",
					name: "Observer",
					slug: "ca2-tedi",
				});
				await db.insert(coreTable(db, workItems)).values({
					id: "ca2-wi",
					orgId: "ca2-org",
					title: "observer",
					disposition: "accepted",
					admissionSpecRevision: "rev-ca2",
					createdAt: now,
					metadata: { repositoryObserver: 1, sha: midSha },
				});
				await db.insert(coreTable(db, workAdmissions)).values({
					id: "ca2-adm",
					orgId: "ca2-org",
					workItemId: "ca2-wi",
					workItemVersion: 1,
					admissionSpecRevision: "rev-ca2",
					executorType: "tedi",
					executorId: "ca2-tedi",
					decision: "admitted",
					decidedAt: now,
					expiresAt: "2026-11-29T00:00:00.000Z",
					createdAt: now,
				});
				await db.insert(coreTable(db, workAttempts)).values({
					id: "ca2-att",
					admissionId: "ca2-adm",
					workItemId: "ca2-wi",
					orgId: "ca2-org",
					executorType: "tedi",
					executorId: "ca2-tedi",
					runtimeState: "running",
					attemptNumber: 1,
					startedAt: now,
					heartbeatAt: now,
					expiresAt: "2026-11-29T00:00:00.000Z",
					metadata: { sha: oldSha },
				});
				await db.insert(coreTable(db, kernelRequests)).values({
					id: "ca2-kr",
					organizationId: "ca2-org",
					ownerUserId: "user-1",
					sourceKind: "home",
					sourceId: "src-1",
					snapshot: { commit: storedSha } as never,
					nextOwner: "owner",
					nextAction: "act",
					lastEventId: "evt-1",
					createdAt: now,
					updatedAt: now,
				});
				await db.insert(coreTable(db, gitCommitAliases)).values([
					{ oldSha, newSha: midSha, repository: "repo" },
					{ oldSha: midSha, newSha, repository: "repo" },
					{ oldSha: storedSha, newSha: snapNew, repository: "repo" },
					{ oldSha: cycA, newSha: cycB, repository: "repo" },
					{ oldSha: cycB, newSha: cycA, repository: "repo" },
				]);
				// Postgres keeps repository_observer as a real column; the D1
				// generated column already derives it from metadata.
				if (store === "postgres" && engine) {
					await engine.query(
						"UPDATE work_items SET repository_observer = 1 WHERE id = $1",
						["ca2-wi"],
					);
				}
			});

			it("resolves alias chains, detects cycles and counts stored commits", async () => {
				expect(await hasCommitAliases(db, "repo")).toHaveLength(1);
				expect(await hasCommitAliases(db, "other")).toHaveLength(0);

				const replacements = await readCommitAliasReplacements(db, "repo", [
					oldSha,
					storedSha,
					"0".repeat(40),
				]);
				expect(replacements).toEqual([
					{ oldSha, newSha },
					{ oldSha: storedSha, newSha: snapNew },
				]);
				await expect(
					readCommitAliasReplacements(db, "repo", [cycA]),
				).rejects.toThrow(/cyclic/i);

				const exact = await findStoredOldCommits(
					db,
					"repo",
					[storedSha, "0".repeat(40)],
					false,
				);
				expect(exact.map((row) => row.sha)).toEqual([storedSha]);
				const prefix = "deadbeef";
				const prefixedSha = `${prefix}${"0".repeat(32)}`;
				await db.insert(coreTable(db, gitCommitAliases)).values({
					oldSha: prefixedSha,
					newSha: "99".repeat(20),
					repository: "repo",
				});
				const short = await findStoredOldCommits(db, "repo", [prefix], true);
				expect(short.map((row) => row.sha)).toEqual([prefix]);

				for (const location of COUNT_LOCATIONS) {
					const page = await readCommitAliasCountPage(db, location, "zzzz");
					expect(page).toEqual([]);
				}
				const attemptPage = await readCommitAliasCountPage(
					db,
					"work_attempts.metadata",
					"",
				);
				expect(attemptPage).toHaveLength(1);
				expect(attemptPage[0]?.id).toBe("ca2-att");
				expect(attemptPage[0]?.state).toBe("running");
				expect(Number(attemptPage[0]?.eligible)).toBe(1);
			});

			it("rewrites stored commits through CAS batches with audit", async () => {
				const changed = await rewriteCommitAliasBatch(db, {
					location: "work_attempts.metadata",
					runId: "run-1",
					repository: "repo",
					actor: { actorId: "tester", actorType: "service" },
					records: [
						{
							id: "ca2-att",
							before: attemptBefore,
							after: attemptAfter,
							changes: [{ from: oldSha, to: newSha }],
						},
					],
				});
				expect(changed).toBe(1);
				const [attempt] = await db
					.select()
					.from(coreTable(db, workAttempts))
					.where(eq(workAttempts.id, "ca2-att"));
				expect(attempt?.metadata).toEqual({ sha: newSha });
				expect(attempt?.version).toBe(2);

				const audit = await db
					.select()
					.from(coreTable(db, auditEvents))
					.where(eq(auditEvents.action, "commit_alias.rewritten"));
				expect(audit).toHaveLength(1);
				expect(audit[0]?.resourceId).toBe("ca2-att");

				await expect(
					rewriteCommitAliasBatch(db, {
						location: "work_attempts.metadata",
						runId: "run-1",
						repository: "repo",
						actor: { actorId: "tester", actorType: "service" },
						records: [
							{
								id: "ca2-att",
								before: attemptBefore,
								after: attemptAfter,
								changes: [{ from: oldSha, to: newSha }],
							},
						],
					}),
				).rejects.toThrow(/CAS conflict/);
			});

			it("rewrites work item metadata and kernel snapshots", async () => {
				await rewriteCommitAliasBatch(db, {
					location: "work_items.metadata",
					runId: "run-1",
					repository: "repo",
					actor: { actorId: "tester", actorType: "service" },
					records: [
						{
							id: "ca2-wi",
							before: itemBefore,
							after: itemAfter,
							changes: [{ from: midSha, to: newSha }],
						},
					],
				});
				const [item] = await db
					.select()
					.from(coreTable(db, workItems))
					.where(eq(workItems.id, "ca2-wi"));
				expect(item?.metadata).toEqual({ repositoryObserver: 1, sha: newSha });
				expect(item?.version).toBe(2);

				await rewriteCommitAliasBatch(db, {
					location: "kernel_requests.snapshot",
					runId: "run-1",
					repository: "repo",
					actor: { actorId: "tester", actorType: "service" },
					records: [
						{
							id: "ca2-kr",
							before: snapshotBefore,
							after: snapshotAfter,
							changes: [{ from: storedSha, to: snapNew }],
						},
					],
				});
				const [request] = await db
					.select()
					.from(coreTable(db, kernelRequests))
					.where(eq(kernelRequests.id, "ca2-kr"));
				expect(request?.snapshot).toEqual({ commit: snapNew });
				expect(request?.version).toBe(2);
			});
		});
	});
