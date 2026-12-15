import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import {
	AppendOnlyApprovalRecordConflictError,
	buildInsertApprovalExecutionReceiptStatement,
	listApprovalExecutionReceipts,
	recordApprovalExecutionReceipt,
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
import { projects } from "../schema/projects";
import { tedis } from "../schema/tedis";
import { tediApprovalRequests } from "../schema/approvals";
import { workAttempts, workEvents, workItems } from "../schema/work-items";
import { workAdmissions } from "../schema/work-factory";
import type { DbClient } from "../client";
import { createMigratedStore } from "./migrated-stores";
import { organizationMembers } from "../schema/organization-members";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../schema/external-agent-identity";
import { createWorkInteraction } from "../queries/work-items/interactions";
import { respondToWorkInteraction } from "../queries/work-items/interaction-responses";

import { readWorkLeadTime } from "../queries/work-items/progress";
import {
	readAgentScorecardActivity,
	readAgentScorecardHistory,
} from "../queries/work-items/agent-scorecard";
import {
	explainAgentScorecardReads,
	readRetentionBacklogReport,
} from "../queries/production-reports";
import { workAgentSessions } from "../schema/work-agent-sessions";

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

		it("reads medians for two rolling completion windows in scope", async () => {
			const observedAt = new Date("2026-12-15T00:00:00.000Z");
			const hour = 3_600_000;
			await seedOrganization(db, "lead-time-org");
			await seedOrganization(db, "lead-time-other-org");
			await db.insert(coreTable(db, projects)).values({
				id: "lead-time-area",
				orgId: "lead-time-org",
				key: "AREA",
				name: "Area",
				createdAt: observedAt.toISOString(),
			});
			const rows = [
				{ id: "at-split", day: 8, hours: 2 },
				{ id: "first", day: 9, hours: 4 },
				{ id: "second", day: 10, hours: 8 },
				{ id: "last-week", day: 5, hours: 12 },
				{ id: "at-cutoff", day: 1, hours: 36 },
				{ id: "old", day: 0, hours: 120 },
				{ id: "future", day: 16, hours: 120 },
				{ id: "no-acceptance", day: 10, hours: null },
				{ id: "bad-order", day: 10, hours: -2 },
				{ id: "other-area", day: 11, hours: 40, projectId: null },
				{
					id: "other-org",
					day: 12,
					hours: 50,
					orgId: "lead-time-other-org",
					projectId: null,
				},
			];
			for (const {
				id,
				day,
				hours,
				orgId = "lead-time-org",
				projectId = "lead-time-area",
			} of rows) {
				const end = Date.UTC(2026, 11, day);
				await db.insert(coreTable(db, workItems)).values({
					id: `lead-time-${id}`,
					orgId,
					projectId,
					title: id,
					disposition: "completed",
					admissionSpecRevision: `spec-${id}`,
					createdAt: new Date(end - 168 * hour).toISOString(),
					acceptedAt:
						hours === null ? null : new Date(end - hours * hour).toISOString(),
					completedAt: new Date(end).toISOString(),
				});
				const completion = {
					id: `lead-time-completed-${id}`,
					orgId,
					workItemId: `lead-time-${id}`,
					eventType: "work.completed",
					actorType: "system",
					actorId: "test",
					occurredAt: new Date(end).toISOString(),
				} as const;
				await db.insert(coreTable(db, workEvents)).values(completion);
				if (id === "at-split") {
					await db
						.insert(coreTable(db, workEvents))
						.values({ ...completion, id: `${completion.id}-duplicate` });
				}
			}
			expect(
				await readWorkLeadTime(
					db,
					"lead-time-org",
					{ kind: "organization" },
					observedAt,
				),
			).toEqual({ thisWeekMs: 6 * hour, lastWeekMs: 24 * hour });
			expect(
				await readWorkLeadTime(
					db,
					"lead-time-org",
					{ kind: "project", projectId: "lead-time-area" },
					observedAt,
				),
			).toEqual({ thisWeekMs: 4 * hour, lastWeekMs: 24 * hour });
			expect(
				await readWorkLeadTime(
					db,
					"lead-time-org",
					{ kind: "organization" },
					observedAt,
					"lead-time-area",
				),
			).toEqual({ thisWeekMs: 40 * hour, lastWeekMs: null });
			expect(
				await readWorkLeadTime(
					db,
					"lead-time-other-org",
					{ kind: "organization" },
					observedAt,
				),
			).toEqual({ thisWeekMs: 50 * hour, lastWeekMs: null });
		});

		it("pairs scorecard Attempts with their sessions by either key form and start time", async () => {
			const org = "scorecard-org";
			await seedOrganization(db, org);
			await seedOrganization(db, "scorecard-other-org");
			await db.insert(coreTable(db, externalAgentPrincipals)).values({
				id: "scorecard-agent",
				organizationId: org,
				key: "scorecard-agent",
				displayName: "Agent",
				credentialBindingType: "owner_user",
				credentialBindingId: "ada",
				createdByType: "user",
				createdById: "ada",
			});
			await db.insert(coreTable(db, workItems)).values(
				["wi-a", "wi-b"].map((id) => ({
					id,
					orgId: org,
					title: id,
					disposition: "accepted" as const,
					admissionSpecRevision: `spec-${id}`,
					createdAt: "2026-11-20T00:00:00.000Z",
				})),
			);
			const expiresAt = "2026-11-29T00:00:00.000Z";
			for (const [
				id,
				workItemId,
				externalSessionKey,
				attemptNumber,
				startedAt,
				finishedAt,
			] of [
				[
					"att-bare",
					"wi-a",
					"bare-key",
					1,
					"2026-11-27T10:00:00.000Z",
					"2026-11-27T11:00:00.000Z",
				],
				[
					"att-prefixed",
					"wi-a",
					"claude:cc-key",
					2,
					"2026-11-27T12:00:00.000Z",
					null,
				],
				[
					"att-none",
					"wi-b",
					"missing-key",
					1,
					"2026-11-27T10:00:00.000Z",
					null,
				],
			] as const) {
				const executorSessionId = `executor-${id}`;
				await db.insert(coreTable(db, externalAgentSessions)).values({
					id: executorSessionId,
					organizationId: org,
					principalId: "scorecard-agent",
					externalSessionKey,
					harness: "codex",
					harnessVersion: "1",
					modelProvider: "test",
					modelId: "test",
					modelVersion: "1",
					identitySource: "explicit",
					startedAt,
					lastSeenAt: startedAt,
				});
				const identity = {
					orgId: org,
					workItemId,
					executorType: "external_agent" as const,
					executorId: "scorecard-agent",
					executorSessionId,
					externalSessionKey,
					expiresAt,
				};
				await db.insert(coreTable(db, workAdmissions)).values({
					...identity,
					id: `adm-${id}`,
					workItemVersion: 1,
					admissionSpecRevision: `spec-${workItemId}`,
					decision: "admitted",
					decidedAt: startedAt,
					createdAt: startedAt,
				});
				await db.insert(coreTable(db, workAttempts)).values({
					...identity,
					id,
					admissionId: `adm-${id}`,
					attemptNumber,
					runtimeState: finishedAt ? "finished" : "running",
					outcome: finishedAt ? "succeeded" : null,
					startedAt,
					heartbeatAt: startedAt,
					finishedAt,
				});
			}
			const session = (
				id: string,
				organizationId: string,
				harness: "codex" | "claude-code",
				sessionKey: string,
				workItemId: string,
				startedAt: string,
			) => ({
				id,
				organizationId,
				userId: "ada",
				harness,
				sessionKey,
				workItemId,
				telemetry: {
					startedAt,
					model: "model-x",
					usage: { input: 10, output: 5 },
				} as never,
				state: "working" as const,
				stateSince: startedAt,
				lastEventAt: startedAt,
			});
			await db
				.insert(coreTable(db, workAgentSessions))
				.values([
					session(
						"s-bare",
						org,
						"codex",
						"bare-key",
						"wi-a",
						"2026-11-27 10:30:00",
					),
					session(
						"s-late",
						org,
						"codex",
						"bare-key-late",
						"wi-a",
						"2026-11-27T10:40:00.000Z",
					),
					session(
						"s-after",
						org,
						"claude-code",
						"bare-key",
						"wi-a",
						"2026-11-27T11:30:00.000Z",
					),
					session(
						"s-cc",
						org,
						"claude-code",
						"cc-key",
						"wi-a",
						"2026-11-27T12:05:00.000Z",
					),
					session(
						"s-foreign",
						"scorecard-other-org",
						"codex",
						"missing-key",
						"wi-b",
						"2026-11-27T10:30:00.000Z",
					),
				]);
			const window = {
				orgId: org,
				since: "2026-11-26T00:00:00.000Z",
				now: "2026-11-28T00:00:00.000Z",
			};
			const history = await readAgentScorecardHistory(db, {
				...window,
				qualityEvidence: false,
			});
			expect(
				history.rows
					.map((row) => [row.id, row.sessionId, row.inputTokens, row.model])
					.sort(),
			).toEqual([
				["att-bare", "s-bare", 10, "model-x"],
				["att-none", null, null, null],
				["att-prefixed", "s-cc", 10, "model-x"],
			]);
			const activity = await readAgentScorecardActivity(db, window);
			expect(
				activity.localMetrics
					.map((metric) => [metric.attemptId, metric.telemetryStartedAt])
					.sort(),
			).toEqual([
				["att-bare", "2026-11-27 10:30:00"],
				["att-bare", "2026-11-27T11:30:00.000Z"],
				["att-prefixed", "2026-11-27T12:05:00.000Z"],
			]);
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

			it("records execution receipts append-only", async () => {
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
				// The shared store also holds scorecard Attempts from earlier tests,
				// so keep only this fixture's rows.
				const attemptPage = (
					await readCommitAliasCountPage(db, "work_attempts.metadata", "")
				).filter((row) => row.id.startsWith("ca2-"));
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

		it("plans the scorecard reads and estimates retention backlogs without reading rows", async () => {
			const plans = await explainAgentScorecardReads(db, {
				orgId: "production-report-org",
				now: new Date(now),
			});
			expect(plans.map((plan) => plan.name)).toEqual([
				"scorecard_history_attempts_30d",
				"scorecard_activity_attempts_24h",
				"scorecard_sessions_for_work_chunk",
			]);
			for (const { plan } of plans) {
				expect(plan.length).toBeGreaterThan(0);
				expect(plan.every((line) => line.trim().length > 0)).toBe(true);
			}
			const report = await readRetentionBacklogReport(db, {
				now: new Date(now),
				deadline: Date.now() + 60_000,
			});
			expect(report.complete).toBe(true);
			expect(report.rows.filter((row) => row.error)).toEqual([]);
			expect(report.rows.every((row) => row.store === store)).toBe(true);
		});

		it("lets the owner, not another member, answer a question routed to their lead agent", async () => {
			const lead = "2592da7a-0000-4000-8000-000000000002";
			await db.insert(coreTable(db, organizations)).values({
				id: "lead-org",
				name: "lead-org",
				slug: "lead-org",
				metadata: {
					delegatedApprovals: { enabled: false, leadAgents: { owner: lead } },
				},
			});
			await db.insert(coreTable(db, organizationMembers)).values(
				["owner", "other"].map((userId) => ({
					id: `lead-org-${userId}`,
					organizationId: "lead-org",
					userId,
					descopeUserId: userId,
					email: `${userId}@example.test`,
					status: "active" as const,
				})),
			);
			await db.insert(coreTable(db, externalAgentPrincipals)).values({
				id: lead,
				organizationId: "lead-org",
				key: "lead",
				displayName: "Lead",
				credentialBindingType: "api_key",
				credentialBindingId: "lead-key",
				createdByType: "user",
				createdById: "owner",
			});
			await db.insert(coreTable(db, workItems)).values({
				id: "lead-wi",
				orgId: "lead-org",
				title: "lane",
				admissionSpecRevision: "rev-lead",
				createdAt: now,
			});
			const request = await createWorkInteraction(db, {
				id: "lead-ask",
				orgId: "lead-org",
				workItemId: "lead-wi",
				kind: "question",
				subject: "Cancel or re-scope?",
				prompt: "?",
				creator: { type: "system", id: "tedix" },
				targetType: "external_agent",
				targetId: lead,
				now,
			});
			const answer = (id: string, userId: string) =>
				respondToWorkInteraction(db, {
					id,
					orgId: "lead-org",
					interactionId: request.id,
					expectedVersion: request.version,
					responder: { type: "user", id: userId },
					responseKind: "answer",
					body: "Cancel it",
					resolvesRequest: true,
					now,
				});
			await expect(answer("lead-not-owner", "other")).rejects.toThrow(
				"Responder is not the request target",
			);
			expect(await answer("lead-owner", "owner")).toMatchObject({
				responderType: "user",
				responderId: "owner",
			});
		});
	});
