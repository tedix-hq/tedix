import { fileURLToPath } from "node:url";
import { eq, inArray } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createPGliteFacade } from "../../test/pglite-facade";
import { organizations } from "../../schema/organizations";
import { projects } from "../../schema/projects";
import { tedis } from "../../schema/tedis";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema/external-agent-identity";
import {
	workAdmissions,
	workApprovalProposals,
	workBudgetReservations,
} from "../../schema/work-factory";
import {
	workAttemptSteps,
	workAttempts,
	workEvents,
	workItemComments,
	workItems,
} from "../../schema/work-items";
import { getWorkApprovalProposal } from "./approval-reads";
import { reassignIdleWork } from "./idle-reassignment";
import { prepareWorkAdmission, previewWorkAdmission } from "./admission-record";
import { deriveWorkItemReadiness } from "./readiness";
import { readWorkListReadiness } from "./list-readiness";
import { listWorkItemReadinessProjection } from "./readiness-projection";
import { listReadyWork } from "./scheduler";
import { listWorkItemsPage } from "./work-item-reads";
import {
	appendWorkAttemptSteps,
	listWorkAttemptSteps,
	sendWorkAttemptMessage,
} from "./attempt-steps";
import { heartbeatWorkItemAttempt } from "./attempt-heartbeat";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { startWorkItemAttempt } from "./attempts";
import {
	listLiveWorkAttemptHolders,
	listWorkItemAttempts,
} from "@tedix/db/queries/work-items/attempt-reads";
import {
	createWorkBudgetEnvelope,
	getWorkBudgetEnvelopeByScope,
	ensureWorkCostAlertEnvelope,
	listWorkBudgetEnvelopes,
	markCreditBudgetAlerted,
	updateWorkBudgetEnvelope,
} from "./budgets";
import {
	createWorkResourcePool,
	getWorkResourcePoolByKey,
	listActiveWorkResourceHolders,
	listWorkResourcePools,
	updateWorkResourcePool,
} from "./resources";
import { readWorkWaitPage } from "./wait";
import { getScopedWorkItem } from "./factory-state";
import { summarizeWorkCostVariance } from "./work-cost-queries";

const at = "2026-11-25T12:00:00.000Z";
const expires = "2099-01-01T00:00:00.000Z";
const executor = { type: "tedi" as const, id: "gardener" };
for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let db: DbQueryClient;
		let postgresEngine: Awaited<
			ReturnType<typeof createPGliteFacade>
		>["engine"];
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "postgres") {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				postgresEngine = fixture.engine;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			} else {
				const sqlite = createMigratedSqlite();
				db = createDbQueryClient(
					createD1Facade(sqlite, { maxBoundParams: 100 }),
				);
				close = () => {
					if (sqlite.isOpen) sqlite.close();
				};
			}
			await db.insert(coreTable(db, organizations)).values({
				id: "orchard",
				name: "Orchard",
				slug: "orchard",
			});
			await db.insert(coreTable(db, tedis)).values({
				id: "gardener",
				organizationId: "orchard",
				name: "Gardener",
				slug: "gardener",
				status: "active",
			});
			await db.insert(coreTable(db, projects)).values({
				id: "trees",
				orgId: "orchard",
				key: "TREES",
				name: "Trees",
				createdAt: at,
			});
			await db.insert(coreTable(db, workItems)).values({
				id: "task",
				orgId: "orchard",
				projectId: "trees",
				title: "Harvest",
				disposition: "accepted",
				admissionSpecRevision: "spec-task",
				createdAt: at,
			});
			await db.insert(coreTable(db, workAdmissions)).values({
				id: "admission",
				orgId: "orchard",
				workItemId: "task",
				workItemVersion: 1,
				admissionSpecRevision: "spec-task",
				executorType: "tedi",
				executorId: "gardener",
				decision: "admitted",
				decidedAt: at,
				expiresAt: expires,
				createdAt: at,
			});
			await db.insert(coreTable(db, workAttempts)).values({
				id: "attempt",
				orgId: "orchard",
				workItemId: "task",
				admissionId: "admission",
				executorType: "tedi",
				executorId: "gardener",
				attemptNumber: 1,
				runtimeState: "running",
				startedAt: at,
				heartbeatAt: at,
				expiresAt: expires,
			});
		}, 120_000);
		afterAll(async () => {
			await close?.();
		});

		it.skipIf(store !== "postgres")(
			"bounds simultaneous Postgres reads across readiness pages",
			async () => {
				const workItemIds = Array.from(
					{ length: 51 },
					(_, index) => `readiness-${index}`,
				);
				await db.insert(coreTable(db, workItems)).values(
					workItemIds.map((id) => ({
						id,
						orgId: "orchard",
						title: id,
						disposition: "accepted" as const,
						createdAt: at,
					})),
				);
				const query = postgresEngine.query.bind(postgresEngine);
				let inFlight = 0;
				let peak = 0;
				const spy = vi
					.spyOn(postgresEngine, "query")
					.mockImplementation(async (...args) => {
						inFlight++;
						peak = Math.max(peak, inFlight);
						try {
							return await query(...args);
						} finally {
							inFlight--;
						}
					});
				try {
					const result = await readWorkListReadiness(db, {
						orgId: "orchard",
						workItemIds: ["task", ...workItemIds],
						observedAt: at,
					});
					expect(result.size).toBe(52);
					expect(result.get(workItemIds[50]!)?.row.ready).toBe(false);
					expect(peak).toBe(2);
				} finally {
					spy.mockRestore();
					const items = coreTable(db, workItems);
					await db.delete(items).where(inArray(items.id, workItemIds));
				}
			},
		);

		it("waits for umbrella children in readiness, dispatch and Attempt start", async () => {
			const items = coreTable(db, workItems);
			const orgId = "orchard";
			const parentId = "umbrella-parent";
			const groupedId = "grouped-parent";
			const childId = "umbrella-child";
			const row = {
				orgId,
				projectId: "trees",
				disposition: "accepted",
				acceptedAt: at,
				createdAt: at,
				workClass: "maintenance",
				purposeExceptionExpiresAt: "2026-12-01T00:00:00.000Z",
				dispatchState: "ready",
				executorType: "tedi",
				executorId: executor.id,
			} as const;
			for (const [id, doneLooksLike] of [
				[parentId, "Done when every child is verified live."],
				[groupedId, "Publish the harvest report."],
			] as const) {
				await db.insert(items).values({
					...row,
					id,
					title: id,
					admissionSpecRevision: `spec-${id}`,
					acceptanceContract: { version: 1, doneLooksLike },
				});
			}
			const input = {
				orgId,
				workItemId: parentId,
				expectedWorkItemVersion: 1,
				expectedAdmissionSpecRevision: `spec-${parentId}`,
				executorType: executor.type,
				executorId: executor.id,
				now: at,
			};
			const admission = await prepareWorkAdmission(db, {
				...input,
				id: "umbrella-admission",
				leaseTtlMs: 60_000,
			});
			for (const [id, parentWorkItemId] of [
				[childId, parentId],
				["grouped-child", groupedId],
			] as const) {
				await db.insert(items).values({
					...row,
					id,
					title: "Check the fruit",
					admissionSpecRevision: `spec-${id}`,
					parentWorkItemId,
				});
			}

			const waiting = {
				ready: false,
				state: "dependencies_blocked",
				reasons: [
					{ code: "dependencies_blocked", detail: "Waiting for its children" },
				],
			};
			const readiness = () =>
				deriveWorkItemReadiness(db, {
					orgId,
					workItemId: parentId,
					derivedAt: at,
				});
			await expect(readiness()).resolves.toMatchObject(waiting);
			const projection = await listWorkItemReadinessProjection(db, {
				orgId,
				workItemIds: [parentId, groupedId],
				observedAt: at,
			});
			expect(
				projection.data.find(({ workItem }) => workItem.id === parentId)
					?.readiness,
			).toMatchObject(waiting);
			expect(
				projection.data.find(({ workItem }) => workItem.id === groupedId)
					?.readiness,
			).toMatchObject({ ready: true });

			const dispatch = () =>
				listWorkItemsPage(db, { orgId, dispatchReadyOnly: true, now: at });
			const scheduled = () => listReadyWork(db, input);
			for (const list of [await dispatch(), await scheduled()]) {
				const ids = list.data.map((entry) =>
					"workItem" in entry ? entry.workItem.id : entry.id,
				);
				expect(ids).not.toContain(parentId);
				expect(ids).toEqual(expect.arrayContaining([groupedId, childId]));
			}
			expect((await previewWorkAdmission(db, input)).rejection).toEqual({
				code: "dependencies_blocked",
				reason: "Waiting for its children",
			});
			const start = () =>
				startWorkItemAttempt(db, {
					priceRunnerSample: async () => null,
					orgId,
					workItemId: parentId,
					admissionId: admission.id,
					admission,
					executor,
					startedAt: at,
					expiresAt: admission.expiresAt,
				});
			// The child appeared after preparation; the start batch must still refuse.
			await expect(start()).rejects.toThrow();
			expect((await listWorkItemAttempts(db, input)).data).toHaveLength(0);

			await db
				.update(items)
				.set({ disposition: "cancelled" })
				.where(eq(items.id, childId));
			await expect(readiness()).resolves.toMatchObject({ ready: true });
			expect((await dispatch()).data.map((item) => item.id)).toContain(
				parentId,
			);
			await expect(start()).resolves.toMatchObject({
				attempt: { runtimeState: "running" },
			});
		});

		it("creates, reads and updates budget envelopes on both stores", async () => {
			const org = await createWorkBudgetEnvelope(db, {
				id: "env-org",
				orgId: "orchard",
				scopeType: "organization",
				scopeId: "orchard",
				limitMicros: 1_000_000,
				reservationMicros: 100_000,
				now: at,
			});
			expect(org).toMatchObject({ version: 1, enabled: true });
			await createWorkBudgetEnvelope(db, {
				id: "env-project",
				orgId: "orchard",
				scopeType: "project",
				scopeId: "trees",
				limitMicros: 500_000,
				reservationMicros: 0,
				currency: "credits",
				now: at,
			});
			expect(
				await getWorkBudgetEnvelopeByScope(db, {
					orgId: "orchard",
					scopeType: "organization",
					scopeId: "orchard",
				}),
			).toMatchObject({ id: "env-org" });
			expect(
				(
					await updateWorkBudgetEnvelope(db, {
						orgId: "orchard",
						envelopeId: "env-org",
						expectedVersion: 1,
						limitMicros: 2_000_000,
						now: at,
					})
				).version,
			).toBe(2);
			expect(
				await markCreditBudgetAlerted(db, {
					orgId: "orchard",
					envelopeId: "env-project",
					limitMicros: 500_000,
					percent: 80,
				}),
			).toMatchObject({ alertedPercent: 80 });
			expect(
				await markCreditBudgetAlerted(db, {
					orgId: "orchard",
					envelopeId: "env-project",
					limitMicros: 500_000,
					percent: 80,
				}),
			).toBeNull();
			const page = await listWorkBudgetEnvelopes(db, {
				orgId: "orchard",
				at,
			});
			expect(page.data.map((row) => row.id).sort()).toEqual([
				"env-org",
				"env-project",
			]);
		});

		it("creates, reads and updates resource pools on both stores", async () => {
			const pool = await createWorkResourcePool(db, {
				id: "pool-gpu",
				orgId: "orchard",
				resourceKey: "gpu",
				allocationMode: "capacity",
				capacity: 2,
				now: at,
			});
			expect(pool).toMatchObject({ version: 1, enabled: true });
			expect(
				await getWorkResourcePoolByKey(db, {
					orgId: "orchard",
					resourceKey: "gpu",
				}),
			).toMatchObject({ id: "pool-gpu" });
			expect(
				(
					await updateWorkResourcePool(db, {
						orgId: "orchard",
						poolId: "pool-gpu",
						expectedVersion: 1,
						capacity: 4,
						now: at,
					})
				).capacity,
			).toBe(4);
			const page = await listWorkResourcePools(db, { orgId: "orchard", at });
			expect(page.data).toHaveLength(1);
			expect(page.data[0]).toMatchObject({
				pool: { id: "pool-gpu" },
				activeReserved: 0,
				effectiveAvailable: 4,
			});
			expect(
				await listActiveWorkResourceHolders(db, {
					orgId: "orchard",
					poolIds: ["pool-gpu", "missing"],
					at,
				}),
			).toEqual([]);
		});

		it("stores attempt steps and messages and pages wait cursors identically", async () => {
			const appended = await appendWorkAttemptSteps(db, {
				orgId: "orchard",
				workItemId: "task",
				attemptId: "attempt",
				executor,
				steps: [{ seq: 1, at: 1, kind: "message", text: "Working" }],
				at,
			});
			expect(appended.accepted).toBe(1);
			const listed = await listWorkAttemptSteps(db, {
				orgId: "orchard",
				workItemId: "task",
				attemptId: "attempt",
				at,
			});
			expect(listed.steps.map((step) => step.seq)).toEqual([1]);
			expect(listed.live).toBe(true);
			const first = await readWorkWaitPage(db, {
				orgId: "orchard",
				workItemId: "task",
			});
			const message = await sendWorkAttemptMessage(db, {
				orgId: "orchard",
				workItemId: "task",
				attemptId: "attempt",
				kind: "follow_up",
				body: "Please hurry",
				sender: { type: "user", id: "person" },
				at,
			});
			expect(message).toMatchObject({ kind: "follow_up" });
			const second = await readWorkWaitPage(db, {
				orgId: "orchard",
				workItemId: "task",
				cursor: first.cursor,
			});
			expect(second.changes.some((change) => change.kind === "message")).toBe(
				true,
			);
		});

		it("lists attempts and live holders and reads approval proposals", async () => {
			const attempts = await listWorkItemAttempts(db, {
				orgId: "orchard",
				workItemId: "task",
			});
			expect(attempts.data.map((attempt) => attempt.id)).toEqual(["attempt"]);
			const readiness = await deriveWorkItemReadiness(db, {
				orgId: "orchard",
				workItemId: "task",
				derivedAt: at,
			});
			expect(
				readiness.gates.find((gate) => gate.gate === "attempt"),
			).toMatchObject({
				evaluation: "failed",
				detail: "Active attempt attempt",
			});
			// Postgres aggregates an empty Attempt history to NULL, not [].
			await db.insert(coreTable(db, workItems)).values({
				id: "unstarted",
				orgId: "orchard",
				projectId: "trees",
				title: "Plant",
				disposition: "accepted",
				admissionSpecRevision: "spec-unstarted",
				createdAt: at,
			});
			expect(
				await deriveWorkItemReadiness(db, {
					orgId: "orchard",
					workItemId: "unstarted",
					derivedAt: at,
				}),
			).toMatchObject({ workItemId: "unstarted" });
			expect(
				(
					await previewWorkAdmission(db, {
						orgId: "orchard",
						workItemId: "task",
						expectedWorkItemVersion: 1,
						expectedAdmissionSpecRevision: "spec-task",
						executorType: "tedi",
						executorId: "gardener",
						now: at,
					})
				).rejection?.code,
			).toBe("already_running");

			const holders = await listLiveWorkAttemptHolders(db, {
				orgId: "orchard",
			});
			expect(holders.get("task")).toMatchObject({
				attemptId: "attempt",
				executorId: "gardener",
			});
			expect(
				(
					await listLiveWorkAttemptHolders(db, {
						orgId: "orchard",
						workItemIds: ["task"],
					})
				).get("task")?.attemptId,
			).toBe("attempt");
			expect(
				(
					await listLiveWorkAttemptHolders(db, {
						orgId: "orchard",
						workItemIds: ["unstarted"],
					})
				).size,
			).toBe(0);
			expect(
				await getWorkApprovalProposal(db, {
					orgId: "orchard",
					proposalId: "missing",
				}),
			).toBeNull();
			expect(
				(
					await db
						.select({ id: workApprovalProposals.id })
						.from(coreTable(db, workApprovalProposals))
				).length,
			).toBe(0);
			expect(
				(
					await db
						.select({ id: workAttemptSteps.id })
						.from(coreTable(db, workAttemptSteps))
				).length,
			).toBe(1);
		});

		it("admits pinned Work only on the declared external session and leaves unpinned Work unchanged", async () => {
			await db.insert(coreTable(db, externalAgentPrincipals)).values({
				id: "runner",
				organizationId: "orchard",
				key: "runner-mbp",
				displayName: "Runner",
				credentialBindingType: "api_key",
				credentialBindingId: "binding",
				createdByType: "user",
				createdById: "person",
			});
			const enroll = (
				id: string,
				harness: string,
				modelProvider: string,
				modelId: string,
			) =>
				db.insert(coreTable(db, externalAgentSessions)).values({
					id,
					organizationId: "orchard",
					principalId: "runner",
					externalSessionKey: `${harness}:${id}`,
					harness,
					harnessVersion: "1.0.0",
					modelProvider,
					modelId,
					modelVersion: `unpinned:${modelId}@${harness}/1.0.0`,
					identitySource: "explicit",
					startedAt: at,
					lastSeenAt: at,
				});
			// An old runner still enrolled on the prior model.
			await enroll("old-session", "devin", "devin", "swe-1");
			await enroll("new-session", "devin", "devin", "swe-2");
			await enroll("codex-session", "codex", "codex", "swe-2");
			await db.insert(coreTable(db, workItems)).values({
				id: "pinned",
				orgId: "orchard",
				projectId: "trees",
				title: "Pinned",
				disposition: "accepted",
				admissionSpecRevision: "spec-pinned",
				workClass: "maintenance",
				purposeExceptionExpiresAt: expires,
				metadata: {
					laneDispatch: {
						state: "ready",
						executor: "devin",
						model: "swe-2",
					},
				},
				createdAt: at,
			});
			await db.insert(coreTable(db, workItems)).values({
				id: "plain",
				orgId: "orchard",
				projectId: "trees",
				title: "Plain",
				disposition: "accepted",
				admissionSpecRevision: "spec-plain",
				workClass: "maintenance",
				purposeExceptionExpiresAt: expires,
				createdAt: at,
			});
			const preview = (workItemId: string, revision: string, session: string) =>
				previewWorkAdmission(db, {
					orgId: "orchard",
					workItemId,
					expectedWorkItemVersion: 1,
					expectedAdmissionSpecRevision: revision,
					executorType: "external_agent",
					executorId: "runner",
					executorSessionId: session,
					externalSessionKey: `devin:${session}`,
					now: at,
				});
			// The old enrolled session reports another model: fail closed.
			expect(
				(await preview("pinned", "spec-pinned", "old-session")).rejection?.code,
			).toBe("capability_blocked");
			// A different harness on the right model is still the wrong session.
			expect(
				(
					await previewWorkAdmission(db, {
						orgId: "orchard",
						workItemId: "pinned",
						expectedWorkItemVersion: 1,
						expectedAdmissionSpecRevision: "spec-pinned",
						executorType: "external_agent",
						executorId: "runner",
						executorSessionId: "codex-session",
						externalSessionKey: "codex:codex-session",
						now: at,
					})
				).rejection?.code,
			).toBe("capability_blocked");
			// The matching devin session on swe-2 admits.
			expect(
				(await preview("pinned", "spec-pinned", "new-session")).rejection,
			).toBeUndefined();
			// A tedi executor cannot satisfy an external-session pin.
			expect(
				(
					await previewWorkAdmission(db, {
						orgId: "orchard",
						workItemId: "pinned",
						expectedWorkItemVersion: 1,
						expectedAdmissionSpecRevision: "spec-pinned",
						executorType: "tedi",
						executorId: "gardener",
						now: at,
					})
				).rejection?.code,
			).toBe("capability_blocked");
			// A second Work with no pin admits the old session as before.
			expect(
				(await preview("plain", "spec-plain", "old-session")).rejection,
			).toBeUndefined();
		});

		async function assignedLane(kind: string) {
			const principalId = `assignment-runner-${kind}`;
			const workItemId = `assigned-lane-${kind}`;
			await db.insert(coreTable(db, externalAgentPrincipals)).values({
				id: principalId,
				organizationId: "orchard",
				key: principalId,
				displayName: "Runner",
				credentialBindingType: "api_key",
				credentialBindingId: principalId,
				createdByType: "user",
				createdById: "person",
			});
			await db.insert(coreTable(db, externalAgentSessions)).values(
				["claude-code", "codex", "t3"].map((harness) => ({
					id: `${harness}-${principalId}`,
					organizationId: "orchard",
					principalId,
					externalSessionKey: `${harness}:${principalId}`,
					harness,
					harnessVersion: "1.0.0",
					modelProvider: "fixture",
					modelId: "fixture",
					modelVersion: "1.0.0",
					identitySource: "explicit" as const,
					startedAt: at,
					lastSeenAt: at,
				})),
			);
			await db.insert(coreTable(db, workItems)).values({
				id: workItemId,
				orgId: "orchard",
				projectId: "trees",
				title: "Assigned lane",
				acceptanceContract: { version: 1, doneLooksLike: "Check the trees" },
				disposition: "accepted",
				admissionSpecRevision: "assigned-to-codex",
				executorType: "external_agent",
				executorId: "codex",
				dispatchState: "ready",
				workClass: "maintenance",
				purposeExceptionExpiresAt: expires,
				createdAt: at,
			});
			const prepare = (
				harness: string,
				expectedAdmissionSpecRevision: string,
			) =>
				prepareWorkAdmission(db, {
					id: crypto.randomUUID(),
					orgId: "orchard",
					workItemId,
					expectedWorkItemVersion: 1,
					expectedAdmissionSpecRevision,
					executorType: "external_agent",
					executorId: principalId,
					executorSessionId: `${harness}-${principalId}`,
					externalSessionKey: `${harness}:${principalId}`,
					now: at,
					leaseTtlMs: 300_000,
				});
			const start = (
				harness: string,
				admission: Awaited<ReturnType<typeof prepare>>,
			) =>
				startWorkItemAttempt(db, {
					priceRunnerSample: async () => null,
					orgId: "orchard",
					workItemId,
					admissionId: admission.id,
					admission,
					executor: { type: "external_agent", id: principalId },
					sessionId: `${harness}-${principalId}`,
					externalSessionKey: `${harness}:${principalId}`,
					startedAt: at,
					expiresAt: admission.expiresAt,
				});
			return {
				principalId,
				workItemId,
				prepare,
				start,
				items: coreTable(db, workItems),
			};
		}

		it("keeps personal pins and admits a T3 session on a stored legacy model pin", async () => {
			const { principalId, workItemId, prepare, start, items } =
				await assignedLane("pin");
			await expect(prepare("claude-code", "assigned-to-codex")).rejects.toThrow(
				"Work is assigned to codex; the verified session reports claude-code",
			);
			const stale = await prepare("codex", "assigned-to-codex");
			await db
				.update(items)
				.set({
					executorId: "t3",
					metadata: {
						laneDispatch: {
							state: "ready",
							executor: "t3",
							model: "fixture",
						},
					},
					admissionSpecRevision: "reassigned-spec",
				})
				.where(eq(items.id, workItemId));
			await expect(start("codex", stale)).rejects.toThrow();
			const started = await start("t3", await prepare("t3", "reassigned-spec"));
			expect(started.attempt.attemptNumber).toBe(1);
			expect(started.attempt.executorSessionId).toBe(`t3-${principalId}`);
		});

		it("releases a Placement pick only when another verified harness wins a later Attempt", async () => {
			const { principalId, workItemId, prepare, start, items } =
				await assignedLane("placement");
			const stale = await prepare("codex", "assigned-to-codex");
			const moved = await reassignIdleWork(db, {
				orgId: "orchard",
				workItemId,
				expectedVersion: 1,
				fromExecutor: "codex",
				executor: "t3",
				reason: "chosen",
				now: at,
				unavailableSince: at,
				minimumIdleMinutes: 1,
				routingPick: {
					executor: "t3",
					model: "fixture",
					effort: null,
					decider: "Clef",
					reason: "Available",
				},
			});
			await expect(start("codex", stale)).rejects.toThrow();
			const revision = moved.admissionSpecRevision;
			await db
				.update(items)
				.set({ metadata: { ...moved.metadata, onlyExecutor: true } })
				.where(eq(items.id, workItemId));
			await expect(prepare("codex", revision)).rejects.toThrow(
				`Work is assigned to ${moved.executorId}; the verified session reports codex`,
			);
			await db
				.update(items)
				.set({ metadata: moved.metadata })
				.where(eq(items.id, workItemId));
			const prior = await start("t3", await prepare("t3", revision));
			await expect(prepare("codex", revision)).rejects.toThrow(
				/active attempt/i,
			);
			await settleWorkItemAttempt(db, {
				orgId: "orchard",
				workItemId,
				attemptId: prior.attempt.id,
				executor: { type: "external_agent", id: principalId },
				sessionId: `t3-${principalId}`,
				externalSessionKey: `t3:${principalId}`,
				outcome: "cancelled",
				settledAt: at,
			});
			const started = await start("codex", await prepare("codex", revision));
			expect(started.workItem.executorId).toBe("any-local");
			expect(started.attempt.executorSessionId).toBe(`codex-${principalId}`);
			const events = coreTable(db, workEvents);
			const rows = await db
				.select({ payload: events.payload })
				.from(events)
				.where(eq(events.attemptId, started.attempt.id));
			expect(rows).toContainEqual({
				payload: expect.objectContaining({
					previousExecutor: { type: "external_agent", id: "t3" },
					harness: "codex",
				}),
			});
		});

		it("holds dispatch when queuing a stop but lets the runner renew its lease", async () => {
			await expect(
				sendWorkAttemptMessage(db, {
					orgId: "orchard",
					workItemId: "task",
					kind: "stop",
					body: "",
					sender: { type: "tedi", id: executor.id },
					at,
				}),
			).resolves.toMatchObject({ kind: "stop", attemptId: "attempt" });
			expect(await getScopedWorkItem(db, "orchard", "task")).toMatchObject({
				dispatchState: "held",
				metadata: { laneDispatch: { reason: expect.stringContaining("stop") } },
			});
			const beat = await heartbeatWorkItemAttempt(db, {
				orgId: "orchard",
				workItemId: "task",
				attemptId: "attempt",
				executor,
				heartbeatAt: "2026-11-25T12:30:00.000Z",
				leaseTtlMs: 600_000,
			});
			expect(beat.expiresAt).toBe("2026-11-25T12:40:00.000Z");
		});

		it("tracks priced failures through an alert envelope and admits a retry above the limit", async () => {
			const scope = { orgId: "orchard", workItemId: "cost-work" };
			const NOW = "2026-10-01T12:00:00.000Z";
			await db.insert(coreTable(db, workItems)).values({
				id: scope.workItemId,
				orgId: scope.orgId,
				title: "Metered work",
				workKind: "coding",
				disposition: "accepted",
				admissionSpecRevision: "test-revision",
				workClass: "maintenance",
				purposeExceptionExpiresAt: expires,
				createdAt: NOW,
			});
			await ensureWorkCostAlertEnvelope(db, {
				...scope,
				expectedCostUsd: 2,
				now: NOW,
			});
			for (const [index, actual] of [5_000_000, null].entries()) {
				const now = `2026-10-01T1${index + 2}:00:00.000Z`;
				const admission = await prepareWorkAdmission(db, {
					...scope,
					id: `cost-admission-${index}`,
					expectedWorkItemVersion: 1,
					expectedAdmissionSpecRevision: "test-revision",
					executorType: executor.type,
					executorId: executor.id,
					leaseTtlMs: 300_000,
					now,
				});
				const { attempt } = await startWorkItemAttempt(db, {
					priceRunnerSample: async () => null,
					...scope,
					admission,
					admissionId: admission.id,
					executor,
					startedAt: now,
					expiresAt: admission.expiresAt,
					metadata: { expectedCostUsd: 2, expectedCostSource: "measured" },
				});
				const result = await settleWorkItemAttempt(db, {
					...scope,
					attemptId: attempt.id,
					executor,
					outcome: "failed",
					settledAt: `2026-10-01T1${index + 2}:01:00.000Z`,
					metadata: {
						runnerCostMicros: actual,
						runnerMetrics: {
							harness: "codex",
							modelId: "m",
							costBasis: actual === null ? "unknown" : "metered_rate",
							estimatedCostUsd: 1,
						},
					},
				});
				expect(result.attempt.metadata.costVariance).toBe(
					actual === null ? null : 2.5,
				);
			}
			const { data } = await listWorkBudgetEnvelopes(db, {
				orgId: scope.orgId,
				scopeType: "work_item",
				scopeId: scope.workItemId,
				at: "2026-10-02T00:00:00.000Z",
			});
			expect(data).toMatchObject([
				{
					mode: "alert",
					reservationMicros: 2_000_000,
					limitMicros: 4_000_000,
					actualCostMicros: 5_000_000,
				},
			]);
			const reservations = coreTable(db, workBudgetReservations);
			expect(
				await db
					.select({
						cost: reservations.consumedMicros,
						state: reservations.state,
					})
					.from(reservations)
					.where(eq(reservations.envelopeId, data[0]!.id))
					.orderBy(reservations.reservedAt),
			).toEqual([
				{ cost: 5_000_000, state: "consumed" },
				{ cost: null, state: "released" },
			]);
			const comments = coreTable(db, workItemComments);
			expect(
				await db
					.select({ body: comments.body })
					.from(comments)
					.where(eq(comments.workItemId, scope.workItemId)),
			).toEqual([
				{ body: expect.stringContaining("Work cost exceeded its alert limit") },
			]);
			const report = await summarizeWorkCostVariance(db, {
				orgId: scope.orgId,
				since: NOW,
				until: "2026-10-08T12:00:00.000Z",
			});
			expect(report.byAgentAndModel).toEqual([
				{
					workKind: "coding",
					agent: "codex",
					model: "m",
					attempts: 2,
					unpricedAttempts: 1,
					actualCostMicros: 5_000_000,
					expectedCostMicros: 4_000_000,
					variance: 2.5,
				},
			]);
			expect(report.worstWorkItems).toMatchObject([
				{ workItemId: "cost-work", overAlertMicros: 1_000_000 },
			]);
			expect(report.unpricedAttempts).toMatchObject([
				{ workItemId: "cost-work", model: "m" },
			]);
		});
	});
