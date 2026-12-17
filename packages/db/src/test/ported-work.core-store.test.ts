import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import {
	buildInsertApprovalExecutionReceiptStatement,
	listApprovalExecutionReceipts,
	recordApprovalExecutionReceipt,
} from "../queries/approval-simulations";
import {
	acquireCalendarCoordinatorLease,
	createCalendarCoordinator,
	disableCalendarCoordinator,
	getCalendarCoordinatorForSubscription,
	listCalendarCoordinatorMirrors,
	putCalendarCoordinatorMirror,
	putCalendarCoordinatorMutation,
	releaseCalendarCoordinatorLease,
	renewCalendarCoordinatorLease,
	updateCalendarCoordinator,
} from "../queries/calendar-coordinator";
import { CommitAliasCountLocationSchema } from "@tedix/api-contract/schemas/commit-alias-counts";
import {
	findStoredOldCommits,
	hasCommitAliases,
	readCommitAliasCountPage,
} from "../queries/commit-alias-counts";
import {
	readCommitAliasReplacements,
	rewriteCommitAliasBatch,
} from "../queries/commit-alias-rewrites";
import { auditEvents } from "../schema/audit-events";
import { gitCommitAliases } from "../schema/git-commit-aliases";
import { kernelRequests } from "../schema/kernel-requests";
import { organizations } from "../schema/organizations";
import { osWorkspaces } from "../schema/os-workspaces";
import { projects } from "../schema/projects";
import { tedis } from "../schema/tedis";
import { tediApprovalRequests } from "../schema/approvals";
import {
	workAttemptOutcomes,
	workAttempts,
	workEvents,
	workItems,
} from "../schema/work-items";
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
import { explainAgentScorecardReads } from "../queries/report-explain";
import { readRetentionBacklogReport } from "../queries/retention-backlog-report";
import { buildAttemptOutcomeInsert } from "../queries/work-items/attempt-outcome-insert";
import { summarizeTaskLabels } from "../queries/work-items/task-label-report";
import { summarizeRoutingOutcomes } from "../queries/work-items/routing-outcome-summaries";
import { workAgentSessions } from "../schema/work-agent-sessions";

const now = "2026-11-28T00:00:00.000Z";

async function seedPrincipal(
	db: DbClient,
	id: string,
	organizationId: string,
	credentialBindingType: "owner_user" | "api_key",
) {
	await db.insert(coreTable(db, externalAgentPrincipals)).values({
		id,
		organizationId,
		key: id,
		displayName: id,
		credentialBindingType,
		credentialBindingId: `${id}-binding`,
		createdByType: "user",
		createdById: "owner",
	});
}

async function seedOrganization(
	db: DbClient,
	id: string,
	metadata?: Record<string, unknown>,
) {
	await db
		.insert(coreTable(db, organizations))
		.values({ id, name: id, slug: id, metadata });
}

for (const store of ["d1", "postgres"] as const)
	describe(`ported work queries on ${store}`, () => {
		let fixture: Awaited<ReturnType<typeof createMigratedStore>>;
		let db: DbClient;
		beforeAll(async () => {
			fixture = await createMigratedStore(store);
			db = fixture.db;
		}, 120000);
		afterAll(() => fixture?.close());

		it("reads realized labels from new and historical settled outcomes", async () => {
			const orgId = "task-label-org";
			const workItemId = "task-label-work";
			const observed = {
				difficulty: "mechanical",
				area: "api",
				size: "small",
			} as const;
			const prediction = {
				difficulty: "hard",
				area: "api",
				size: "large",
			} as const;
			await seedOrganization(db, orgId);
			await db
				.insert(coreTable(db, tedis))
				.values({
					id: "task-label-worker",
					organizationId: orgId,
					name: "Worker",
					slug: "worker",
				});
			const expiresAt = "2099-01-01T00:00:00.000Z";
			await db.insert(coreTable(db, workItems)).values({
				id: workItemId,
				orgId,
				title: "Work",
				disposition: "accepted",
				createdAt: now,
				workClass: "maintenance",
				admissionSpecRevision: "task-label-spec",
			});
			for (const attemptNumber of [1, 2]) {
				const attemptId = `task-label-attempt-${attemptNumber}`;
				const admissionId = `task-label-admission-${attemptNumber}`;
				const identity = {
					orgId,
					workItemId,
					executorType: "tedi",
					executorId: "task-label-worker",
				} as const;
				await db.insert(coreTable(db, workAdmissions)).values({
					...identity,
					id: admissionId,
					workItemVersion: 1,
					admissionSpecRevision: "task-label-spec",
					decision: "admitted",
					decidedAt: now,
					createdAt: now,
					expiresAt,
				});
				await db.insert(coreTable(db, workAttempts)).values({
					...identity,
					id: attemptId,
					admissionId,
					expiresAt,
					attemptNumber,
					runtimeState: "finished",
					outcome: "succeeded",
					startedAt: now,
					heartbeatAt: now,
					finishedAt: now,
					metadata: {
						routing: { clef: { features: prediction } },
						runnerChanges: { area: "api", areaCount: 1, filesChanged: 1 },
						runnerMetrics: { tokensOut: 200 },
					},
				});
				await buildAttemptOutcomeInsert(db, {
					attemptId,
					orgId,
					workItemId,
					version: 1,
					runtimeState: "finished",
					outcome: "succeeded",
					finishedAt: now,
				});
				const outcomes = coreTable(db, workAttemptOutcomes);
				const [persisted] = await db
					.select({ metadata: outcomes.metadata })
					.from(outcomes)
					.where(eq(outcomes.attemptId, attemptId));
				expect(persisted?.metadata.realizedTaskFeatures).toEqual({
					...observed,
					effort: "small",
				});
				if (attemptNumber === 2) {
					await db
						.update(outcomes)
						.set({
							metadata: {
								routing: { clef: { features: prediction } },
							},
						})
						.where(eq(outcomes.attemptId, attemptId));
				}
			}
			const report = await summarizeTaskLabels(db, {
				orgId,
				now: Date.parse(now),
			});
			expect(
				report.groups.filter((group) => group.dimension === "effort"),
			).toHaveLength(2);
			expect(
				report.groups.filter((group) => group.dimension === "effort"),
			).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						workClass: "maintenance",
						compared: 1,
						matched: 0,
					}),
					expect.objectContaining({ workClass: null, compared: 1, matched: 0 }),
				]),
			);
			expect(
				await summarizeRoutingOutcomes(db, {
					orgId,
					since: now,
					until: now,
					features: observed,
				}),
			).toMatchObject([{ attempts: 2, successes: 2 }]);
		});

		it("reads medians for two rolling completion windows in scope", async () => {
			const observedAt = new Date("2026-12-15T00:00:00.000Z");
			const hour = 3_600_000;
			const org = "lead-time-org";
			const otherOrg = "lead-time-other-org";
			await seedOrganization(db, org);
			await seedOrganization(db, otherOrg);
			await db.insert(coreTable(db, projects)).values({
				id: "lead-time-area",
				orgId: org,
				key: "AREA",
				name: "Area",
				createdAt: observedAt.toISOString(),
			});
			const rows: Array<[string, number, number | null, string?, null?]> = [
				["at-split", 8, 2],
				["first", 9, 4],
				["second", 10, 8],
				["last-week", 5, 12],
				["at-cutoff", 1, 36],
				["old", 0, 120],
				["future", 16, 120],
				["no-acceptance", 10, null],
				["bad-order", 10, -2],
				["other-area", 11, 40, org, null],
				["other-org", 12, 50, otherOrg, null],
			];
			for (const [id, day, hours, orgId = org, projectId] of rows) {
				const end = Date.UTC(2026, 11, day);
				const at = (offsetHours: number) =>
					new Date(end - offsetHours * hour).toISOString();
				await db.insert(coreTable(db, workItems)).values({
					id: `lead-time-${id}`,
					orgId,
					projectId: projectId === null ? null : "lead-time-area",
					title: id,
					disposition: "completed",
					admissionSpecRevision: `spec-${id}`,
					createdAt: at(168),
					acceptedAt: hours === null ? null : at(hours),
					completedAt: at(0),
				});
				const completion = {
					id: `lead-time-completed-${id}`,
					orgId,
					workItemId: `lead-time-${id}`,
					eventType: "work.completed",
					actorType: "system",
					actorId: "test",
					occurredAt: at(0),
				} as const;
				const duplicate = { ...completion, id: `${completion.id}-duplicate` };
				await db
					.insert(coreTable(db, workEvents))
					.values(id === "at-split" ? [completion, duplicate] : [completion]);
			}
			const organization = { kind: "organization" } as const;
			const project = { kind: "project", projectId: "lead-time-area" } as const;
			for (const [orgId, scope, excluded, thisWeek, lastWeek] of [
				[org, organization, undefined, 6, 24],
				[org, project, undefined, 4, 24],
				[org, organization, "lead-time-area", 40, null],
				[otherOrg, organization, undefined, 50, null],
			] as const)
				expect(
					await readWorkLeadTime(db, orgId, scope, observedAt, excluded),
				).toEqual({
					thisWeekMs: thisWeek * hour,
					lastWeekMs: lastWeek && lastWeek * hour,
				});
		});

		it("pairs scorecard Attempts with their sessions by either key form and start time", async () => {
			const org = "scorecard-org";
			const at = (time: string) => `2026-11-27T${time}:00.000Z`;
			await seedOrganization(db, org);
			await seedOrganization(db, "other");
			await seedPrincipal(db, "scorecard-agent", org, "owner_user");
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
			for (const [id, workItemId, key, attemptNumber, start, end] of [
				["att-bare", "wi-a", "bare-key", 1, at("10:00"), at("11:00")],
				["att-prefixed", "wi-a", "claude:cc-key", 2, at("12:00"), null],
				["att-none", "wi-b", "missing-key", 1, at("10:00"), null],
			] as const) {
				const executorSessionId = `executor-${id}`;
				await db.insert(coreTable(db, externalAgentSessions)).values({
					id: executorSessionId,
					organizationId: org,
					principalId: "scorecard-agent",
					externalSessionKey: key,
					harness: "codex",
					harnessVersion: "1",
					modelProvider: "test",
					modelId: "test",
					modelVersion: "1",
					identitySource: "explicit",
					startedAt: start,
					lastSeenAt: start,
				});
				const identity = {
					orgId: org,
					workItemId,
					executorType: "external_agent" as const,
					executorId: "scorecard-agent",
					executorSessionId,
					externalSessionKey: key,
					expiresAt: "2026-11-29T00:00:00.000Z",
				};
				await db.insert(coreTable(db, workAdmissions)).values({
					...identity,
					id: `adm-${id}`,
					workItemVersion: 1,
					admissionSpecRevision: `spec-${workItemId}`,
					decision: "admitted",
					decidedAt: start,
					createdAt: start,
				});
				await db.insert(coreTable(db, workAttempts)).values({
					...identity,
					id,
					admissionId: `adm-${id}`,
					attemptNumber,
					runtimeState: end ? "finished" : "running",
					outcome: end ? "succeeded" : null,
					startedAt: start,
					heartbeatAt: start,
					finishedAt: end,
				});
			}
			const session = (
				id: string,
				harness: "codex" | "claude-code",
				sessionKey: string,
				startedAt: string,
				organizationId = org,
				workItemId = "wi-a",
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
					session("s-bare", "codex", "bare-key", "2026-11-27 10:30:00"),
					session("s-late", "codex", "bare-key-late", at("10:40")),
					session("s-after", "claude-code", "bare-key", at("11:30")),
					session("s-cc", "claude-code", "cc-key", at("12:05")),
					session(
						"s-foreign",
						"codex",
						"missing-key",
						at("10:30"),
						"other",
						"wi-b",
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
				["att-bare", at("11:30")],
				["att-prefixed", at("12:05")],
			]);
		});

		describe("approval-simulations", () => {
			const receipt = {
				organizationId: "ap-org",
				canonicalInputHash: "exec-input",
				recordHash: "exec-hash",
				baselineFenceOutcome: "matched" as const,
				outcome: "succeeded" as const,
				observedResult: { done: true },
				providerReceiptRefs: [],
				executedAt: now,
				createdAt: now,
			};
			beforeAll(async () => {
				const tediId = "55555555-5555-4555-8555-555555555555";
				await seedOrganization(db, "ap-org");
				await db.insert(coreTable(db, tedis)).values({
					id: tediId,
					organizationId: "ap-org",
					name: "Sim",
					slug: "ap-tedi",
				});
				await db.insert(coreTable(db, tediApprovalRequests)).values(
					(["pending", "approved"] as const).map((status, index) => ({
						id: `ap-req-${index + 1}`,
						tediId,
						orgId: "ap-org",
						actionType: "test.action",
						description: status,
						payload: {},
						status,
						createdAt: now,
						expiresAt: "2027-01-01T00:00:00.000Z",
					})),
				);
			});

			it("records execution receipts append-only", async () => {
				const record = (id: string) =>
					recordApprovalExecutionReceipt(db, {
						...receipt,
						id,
						approvalRequestId: "ap-req-2",
						idempotencyKey: "exec-1",
					});
				const first = await record("ap-rcpt-1");
				expect(first.outcome).toBe("succeeded");
				expect((await record("ap-rcpt-2")).id).toBe(first.id);
				expect(
					await listApprovalExecutionReceipts(db, {
						organizationId: "ap-org",
						approvalRequestId: "ap-req-2",
					}),
				).toHaveLength(1);
			});

			it("buildInsertApprovalExecutionReceiptStatement fences on approved status", async () => {
				const build = (id: string, approvalRequestId: string) =>
					buildInsertApprovalExecutionReceiptStatement(db, {
						...receipt,
						id,
						approvalRequestId,
						idempotencyKey: `batched-${id}`,
						baselineFenceOutcome: "not_checked",
					});
				expect(await build("ap-rcpt-b1", "ap-req-2")).toHaveLength(1);
				await expect(build("ap-rcpt-b2", "ap-req-1")).rejects.toThrow();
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
				expect(
					await acquireCalendarCoordinatorLease(db, scope, 1, "lease-1", t0),
				).toMatchObject({ leaseId: "lease-1", fence: 1 });
				const mutation = (fence: number, id: string) =>
					putCalendarCoordinatorMutation(
						db,
						scope,
						"lease-1",
						fence,
						{
							...scope,
							id,
							planId: "cc-plan-1",
							actionId: id,
							state: "intent",
							mutation: JSON.stringify({ move: true }),
							updatedAt: now,
						},
						t0,
					);
				expect(await mutation(1, "cc-mut-1")).toHaveLength(1);
				expect(await mutation(99, "cc-mut-2")).toHaveLength(0);
				const mirror = JSON.stringify({ ok: true });
				expect(
					await putCalendarCoordinatorMirror(
						db,
						scope,
						"lease-1",
						1,
						{
							...scope,
							id: "cc-mir-1",
							sourceKey: "s",
							destinationKey: "d",
							mirror,
						},
						t0,
					),
				).toHaveLength(1);
				expect(await listCalendarCoordinatorMirrors(db, scope)).toHaveLength(1);
				const forSubscription = (id: string) =>
					getCalendarCoordinatorForSubscription(db, "cc-org", id);
				expect((await forSubscription("sub-1"))?.id).toBe("cc-cfg");
				expect(await forSubscription("sub-other")).toBeUndefined();
				const renew = (fence: number) =>
					renewCalendarCoordinatorLease(db, scope, 1, "lease-1", fence, t0);
				expect(await renew(1)).toBeDefined();
				expect(await renew(99)).toBeUndefined();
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
		});

		describe("commit-aliases", () => {
			const oldSha = "a1".repeat(20);
			const midSha = "b2".repeat(20);
			const newSha = "c3".repeat(20);
			const storedSha = "d4".repeat(20);
			const snapNew = "77".repeat(20);
			const cycA = "e5".repeat(20);
			const cycB = "f6".repeat(20);
			const zero = "0".repeat(40);
			const prefixedSha = `deadbeef${"0".repeat(32)}`;
			const rewrite = (
				location: Parameters<typeof rewriteCommitAliasBatch>[1]["location"],
				id: string,
				from: string,
				to: string,
				document: (sha: string) => object,
			) =>
				rewriteCommitAliasBatch(db, {
					location,
					runId: "run-1",
					repository: "repo",
					actor: { actorId: "tester", actorType: "service" },
					records: [
						{
							id,
							before: JSON.stringify(document(from)),
							after: JSON.stringify(document(to)),
							changes: [{ from, to }],
						},
					],
				});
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
				const identity = {
					orgId: "ca2-org",
					workItemId: "ca2-wi",
					executorType: "tedi",
					executorId: "ca2-tedi",
					expiresAt: "2026-11-29T00:00:00.000Z",
				} as const;
				await db.insert(coreTable(db, workAdmissions)).values({
					...identity,
					id: "ca2-adm",
					workItemVersion: 1,
					admissionSpecRevision: "rev-ca2",
					decision: "admitted",
					decidedAt: now,
					createdAt: now,
				});
				await db.insert(coreTable(db, workAttempts)).values({
					...identity,
					id: "ca2-att",
					admissionId: "ca2-adm",
					runtimeState: "running",
					attemptNumber: 1,
					startedAt: now,
					heartbeatAt: now,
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
					{ oldSha: prefixedSha, newSha: "99".repeat(20), repository: "repo" },
				]);
				// Postgres keeps repository_observer as a real column; the D1
				// generated column already derives it from metadata.
				await fixture.engine?.query(
					"UPDATE work_items SET repository_observer = 1 WHERE id = $1",
					["ca2-wi"],
				);
			});

			it("resolves alias chains, detects cycles and counts stored commits", async () => {
				expect(await hasCommitAliases(db, "repo")).toHaveLength(1);
				expect(await hasCommitAliases(db, "other")).toHaveLength(0);
				const replacements = await readCommitAliasReplacements(db, "repo", [
					oldSha,
					storedSha,
					zero,
				]);
				expect(replacements).toEqual([
					{ oldSha, newSha },
					{ oldSha: storedSha, newSha: snapNew },
				]);
				await expect(
					readCommitAliasReplacements(db, "repo", [cycA]),
				).rejects.toThrow(/cyclic/i);
				const stored = (shas: string[], prefix: boolean) =>
					findStoredOldCommits(db, "repo", shas, prefix);
				expect(await stored([storedSha, zero], false)).toEqual([
					{ sha: storedSha },
				]);
				expect(await stored(["deadbeef"], true)).toEqual([{ sha: "deadbeef" }]);
				for (const location of CommitAliasCountLocationSchema.options)
					expect(await readCommitAliasCountPage(db, location, "zzzz")).toEqual(
						[],
					);
				// The shared store also holds scorecard Attempts from earlier tests,
				// so keep only this fixture's rows.
				const attemptPage = (
					await readCommitAliasCountPage(db, "work_attempts.metadata", "")
				).filter((row) => row.id.startsWith("ca2-"));
				expect(attemptPage).toMatchObject([
					{ id: "ca2-att", state: "running" },
				]);
				expect(Number(attemptPage[0]?.eligible)).toBe(1);
			});

			it("rewrites each stored location through CAS batches with audit", async () => {
				const attempt = () =>
					rewrite(
						"work_attempts.metadata",
						"ca2-att",
						oldSha,
						newSha,
						(sha) => ({ sha }),
					);
				expect(await attempt()).toBe(1);
				const item = (sha: string) => ({ repositoryObserver: 1, sha });
				await rewrite("work_items.metadata", "ca2-wi", midSha, newSha, item);
				await rewrite(
					"kernel_requests.snapshot",
					"ca2-kr",
					storedSha,
					snapNew,
					(commit) => ({ commit }),
				);
				const read = async (
					table: typeof workAttempts | typeof workItems | typeof kernelRequests,
					id: string,
				) =>
					(
						await db.select().from(coreTable(db, table)).where(eq(table.id, id))
					)[0];
				expect(await read(workAttempts, "ca2-att")).toMatchObject({
					metadata: { sha: newSha },
					version: 2,
				});
				expect(await read(workItems, "ca2-wi")).toMatchObject({
					metadata: item(newSha),
					version: 2,
				});
				expect(await read(kernelRequests, "ca2-kr")).toMatchObject({
					snapshot: { commit: snapNew },
					version: 2,
				});
				const audit = await db
					.select()
					.from(coreTable(db, auditEvents))
					.where(eq(auditEvents.action, "commit_alias.rewritten"));
				expect(audit.map((event) => event.resourceId).sort()).toEqual([
					"ca2-att",
					"ca2-kr",
					"ca2-wi",
				]);
				await expect(attempt()).rejects.toThrow(/CAS conflict/);
			});
		});

		it("explains the scorecard reads and estimates retention backlogs on this store", async () => {
			const plans = await explainAgentScorecardReads(db, {
				orgId: "production-report-org",
				now: new Date(now),
			});
			expect(plans.length).toBeGreaterThan(0);
			for (const { plan } of plans)
				expect(plan.length && plan.every((line) => line.trim())).toBeTruthy();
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
			await seedOrganization(db, "lead-org", {
				delegatedApprovals: { enabled: false, leadAgents: { owner: lead } },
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
			await seedPrincipal(db, lead, "lead-org", "api_key");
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
