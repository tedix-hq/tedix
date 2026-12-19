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
	workBudgetReservations,
} from "../../schema/work-factory";
import { workAttempts } from "../../schema/work-attempts";
import { workEvents } from "../../schema/work-events";
import { workItemComments, workItems } from "../../schema/work-items";
import { getWorkApprovalProposal } from "./approval-reads";
import { reassignIdleWork } from "./idle-reassignment";
import { prepareWorkAdmission, previewWorkAdmission } from "./admission-record";
import { deriveWorkItemReadiness, readWorkItemReadiness } from "./readiness";
import { grantLaneAttempt } from "./lane-attempt-grants";
import { readWorkListReadiness } from "./list-readiness";
import { listWorkItemReadinessProjection } from "./readiness-projection";
import { listReadyWork } from "./scheduler";
import { listWorkItemsPage } from "./work-item-lists";
import { appendWorkAttemptSteps } from "./attempt-step-writes";
import { listWorkAttemptSteps } from "./attempt-step-reads";
import { sendWorkAttemptMessage } from "./attempt-messages";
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
import { summarizeWorkCostVariance } from "./work-cost-variance";

const at = "2026-11-25T12:00:00.000Z";
const expires = "2099-01-01T00:00:00.000Z";
const orgId = "orchard";
const task = { orgId, workItemId: "task" };
const executor = { type: "tedi" as const, id: "gardener" };
const tedi = {
	orgId,
	executorType: executor.type,
	executorId: executor.id,
	now: at,
};
const runnable = {
	workClass: "maintenance",
	purposeExceptionExpiresAt: expires,
} as const;
type Admission = Awaited<ReturnType<typeof prepareWorkAdmission>>;

for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let db: DbQueryClient;
		let postgresEngine: Awaited<
			ReturnType<typeof createPGliteFacade>
		>["engine"];
		let close: () => void | Promise<void>;
		let taskAttempt: string;

		const insertWork = (
			id: string,
			values: Partial<typeof workItems.$inferInsert> = {},
		) =>
			db.insert(coreTable(db, workItems)).values({
				id,
				orgId,
				projectId: "trees",
				title: id,
				disposition: "accepted",
				admissionSpecRevision: `spec-${id}`,
				createdAt: at,
				...values,
			});
		const insertSessions = (
			principalId: string,
			sessions: ReadonlyArray<[id: string, harness: string, model: string]>,
		) =>
			db.insert(coreTable(db, externalAgentSessions)).values(
				sessions.map(([id, harness, modelId]) => ({
					id,
					organizationId: orgId,
					principalId,
					externalSessionKey: `${harness}:${id}`,
					harness,
					harnessVersion: "1.0.0",
					modelProvider: harness,
					modelId,
					modelVersion: `unpinned:${modelId}@${harness}/1.0.0`,
					identitySource: "explicit" as const,
					startedAt: at,
					lastSeenAt: at,
				})),
			);
		const insertPrincipal = (id: string) =>
			db.insert(coreTable(db, externalAgentPrincipals)).values({
				id,
				organizationId: orgId,
				key: id,
				displayName: "Runner",
				credentialBindingType: "api_key",
				credentialBindingId: id,
				createdByType: "user",
				createdById: "person",
			});
		const admissionInput = (
			workItemId: string,
			extra: Partial<Parameters<typeof prepareWorkAdmission>[1]> = {},
		) => ({
			...tedi,
			workItemId,
			expectedWorkItemVersion: 1,
			expectedAdmissionSpecRevision: `spec-${workItemId}`,
			...extra,
		});
		const preview = async (...args: Parameters<typeof admissionInput>) =>
			(await previewWorkAdmission(db, admissionInput(...args))).rejection;
		const prepare = (...args: Parameters<typeof admissionInput>) =>
			prepareWorkAdmission(db, {
				id: crypto.randomUUID(),
				leaseTtlMs: 300_000,
				...admissionInput(...args),
			});
		const readiness = (workItemId: string) =>
			deriveWorkItemReadiness(db, { orgId, workItemId, derivedAt: at });
		const start = (
			workItemId: string,
			admission: Admission,
			extra: Partial<Parameters<typeof startWorkItemAttempt>[1]> = {},
		) =>
			startWorkItemAttempt(db, {
				priceRunnerSample: async () => null,
				orgId,
				workItemId,
				admissionId: admission.id,
				admission,
				executor,
				startedAt: at,
				expiresAt: admission.expiresAt,
				...extra,
			});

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
			await db
				.insert(coreTable(db, organizations))
				.values({ id: orgId, name: "Orchard", slug: orgId });
			await db.insert(coreTable(db, tedis)).values({
				id: executor.id,
				organizationId: orgId,
				name: "Gardener",
				slug: executor.id,
				status: "active",
			});
			await db.insert(coreTable(db, projects)).values({
				id: "trees",
				orgId,
				key: "TREES",
				name: "Trees",
				createdAt: at,
			});
			await insertWork("task", runnable);
			const admission = await prepare("task", { leaseTtlMs: 3_600_000 });
			taskAttempt = (await start("task", admission)).attempt.id;
		}, 120_000);
		afterAll(async () => {
			await close?.();
		});

		it("grants one run for the unchanged default failure limit shown by readiness", async () => {
			const workItemId = "lane-versioned-retry";
			const executorId = "retry-runner";
			const executorSessionId = "retry-session";
			const externalSessionKey = `codex:${executorSessionId}`;
			const lane = { executorType: "external_agent", executorId } as const;
			await insertPrincipal(executorId);
			await insertSessions(executorId, [[executorSessionId, "codex", "model"]]);
			await insertWork(workItemId, {
				...runnable,
				...lane,
				dispatchState: "ready",
			});
			const identity = {
				orgId,
				workItemId,
				...lane,
				executorSessionId,
				externalSessionKey,
			};
			for (const attemptNumber of [1, 2]) {
				const admissionId = `${workItemId}-admission-${attemptNumber}`;
				await db.insert(coreTable(db, workAdmissions)).values({
					...identity,
					id: admissionId,
					workItemVersion: 1,
					admissionSpecRevision: `spec-${workItemId}`,
					decision: "admitted",
					decidedAt: at,
					expiresAt: expires,
					createdAt: at,
				});
				await db.insert(coreTable(db, workAttempts)).values({
					...identity,
					id: `${workItemId}-attempt-${attemptNumber}`,
					admissionId,
					attemptNumber,
					runtimeState: "failed",
					outcome: "failed",
					startedAt: at,
					heartbeatAt: at,
					expiresAt: expires,
					finishedAt: at,
				});
			}
			const read = () =>
				readWorkItemReadiness(db, { orgId, workItemId, derivedAt: at });
			const held = await read();
			if (!held || !("laneRetry" in held.readiness))
				throw new Error("Expected readiness to offer a retry");
			expect(held?.readiness).toMatchObject({
				state: "evaluation_required",
				laneRetry: { workItemVersion: 1, attemptId: `${workItemId}-attempt-2` },
			});
			const retry = held.readiness.laneRetry;
			const grant = {
				orgId,
				workItemId,
				attemptId: retry.attemptId,
				expectedWorkItemVersion: retry.workItemVersion,
				requireFailureLimit: true,
				actor: { type: "user", id: "owner" } as const,
				reason: "Allow one more run",
				now: at,
			};
			await expect(grantLaneAttempt(db, grant)).resolves.toMatchObject({
				attemptId: retry.attemptId,
			});
			expect((await read())?.readiness).toMatchObject({ state: "ready" });
			await expect(grantLaneAttempt(db, grant)).rejects.toMatchObject({
				code: "CONFLICT",
			});
		});

		it.skipIf(store !== "postgres")(
			"batches Attempt history while bounding simultaneous readiness reads",
			async () => {
				const workItemIds = Array.from(
					{ length: 51 },
					(_, index) => `readiness-${index}`,
				);
				for (const id of workItemIds) await insertWork(id);
				const query = postgresEngine.query.bind(postgresEngine);
				let inFlight = 0;
				let peak = 0;
				let historyQueries = 0;
				const spy = vi
					.spyOn(postgresEngine, "query")
					.mockImplementation(async (...args) => {
						if (args[0].includes("readiness_attempt_history")) historyQueries++;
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
						orgId,
						workItemIds: ["task", ...workItemIds],
						observedAt: at,
					});
					expect(result.size).toBe(52);
					expect(result.get(workItemIds[50]!)?.row.ready).toBe(false);
					expect(peak).toBe(2);
					expect(historyQueries).toBe(2);
				} finally {
					spy.mockRestore();
					const items = coreTable(db, workItems);
					await db.delete(items).where(inArray(items.id, workItemIds));
				}
			},
		);

		it("waits for umbrella children in readiness, dispatch and Attempt start", async () => {
			const items = coreTable(db, workItems);
			const parentId = "umbrella-parent";
			const groupedId = "grouped-parent";
			const childId = "umbrella-child";
			const row = {
				...runnable,
				acceptedAt: at,
				purposeExceptionExpiresAt: "2026-12-01T00:00:00.000Z",
				dispatchState: "ready",
				executorType: "tedi",
				executorId: executor.id,
			} as const;
			for (const [id, doneLooksLike] of [
				[parentId, "Done when every child is verified live."],
				[groupedId, "Publish the harvest report."],
			] as const)
				await insertWork(id, {
					...row,
					acceptanceContract: { version: 1, doneLooksLike },
				});
			const admission = await prepare(parentId);
			for (const [id, parentWorkItemId] of [
				[childId, parentId],
				["grouped-child", groupedId],
			] as const)
				await insertWork(id, { ...row, parentWorkItemId });

			const waiting = {
				ready: false,
				state: "dependencies_blocked",
				reasons: [
					{ code: "dependencies_blocked", detail: "Waiting for its children" },
				],
			};
			await expect(readiness(parentId)).resolves.toMatchObject(waiting);
			const projection = await listWorkItemReadinessProjection(db, {
				orgId,
				workItemIds: [parentId, groupedId],
				observedAt: at,
			});
			const projected = (id: string) =>
				projection.data.find(({ workItem }) => workItem.id === id)?.readiness;
			expect(projected(parentId)).toMatchObject(waiting);
			expect(projected(groupedId)).toMatchObject({ ready: true });

			const page = { orgId, dispatchReadyOnly: true, now: at };
			const dispatched = async () =>
				(await listWorkItemsPage(db, page)).data.map(({ id }) => id);
			const { data: scheduled } = await listReadyWork(db, tedi);
			for (const ids of [
				await dispatched(),
				scheduled.map((r) => r.workItem.id),
			]) {
				expect(ids).not.toContain(parentId);
				expect(ids).toEqual(expect.arrayContaining([groupedId, childId]));
			}
			expect(await preview(parentId)).toEqual({
				code: "dependencies_blocked",
				reason: "Waiting for its children",
			});
			// The child appeared after preparation; the start batch must still refuse.
			await expect(start(parentId, admission)).rejects.toThrow();
			expect(
				(await listWorkItemAttempts(db, { orgId, workItemId: parentId })).data,
			).toHaveLength(0);

			await db
				.update(items)
				.set({ disposition: "cancelled" })
				.where(eq(items.id, childId));
			expect(await readiness(parentId)).toMatchObject({ ready: true });
			expect(await dispatched()).toContain(parentId);
			await expect(start(parentId, admission)).resolves.toMatchObject({
				attempt: { runtimeState: "running" },
			});
		});

		it("creates, reads and updates budget envelopes and resource pools on both stores", async () => {
			const envelope = (id: string, scopeType: "organization" | "project") =>
				createWorkBudgetEnvelope(db, {
					id,
					orgId,
					scopeType,
					scopeId: scopeType === "project" ? "trees" : orgId,
					limitMicros: 500_000,
					reservationMicros: 0,
					...(scopeType === "project" ? { currency: "credits" } : {}),
					now: at,
				});
			await envelope("env-org", "organization");
			await envelope("env-project", "project");
			expect(
				await getWorkBudgetEnvelopeByScope(db, {
					orgId,
					scopeType: "organization",
					scopeId: orgId,
				}),
			).toMatchObject({ id: "env-org" });
			const updated = await updateWorkBudgetEnvelope(db, {
				orgId,
				envelopeId: "env-org",
				expectedVersion: 1,
				limitMicros: 2_000_000,
				now: at,
			});
			expect(updated.version).toBe(2);
			const alert = () =>
				markCreditBudgetAlerted(db, {
					orgId,
					envelopeId: "env-project",
					limitMicros: 500_000,
					percent: 80,
				});
			expect(await alert()).toMatchObject({ alertedPercent: 80 });
			expect(await alert()).toBeNull();
			const page = await listWorkBudgetEnvelopes(db, { orgId, at });
			expect(page.data.map((row) => row.id).sort()).toEqual([
				"env-org",
				"env-project",
			]);

			await createWorkResourcePool(db, {
				id: "pool-gpu",
				orgId,
				resourceKey: "gpu",
				allocationMode: "capacity",
				capacity: 2,
				now: at,
			});
			expect(
				await getWorkResourcePoolByKey(db, { orgId, resourceKey: "gpu" }),
			).toMatchObject({ id: "pool-gpu" });
			const pool = await updateWorkResourcePool(db, {
				orgId,
				poolId: "pool-gpu",
				expectedVersion: 1,
				capacity: 4,
				now: at,
			});
			expect(pool.capacity).toBe(4);
			const pools = await listWorkResourcePools(db, { orgId, at });
			expect(pools.data).toMatchObject([
				{ pool: { id: "pool-gpu" }, activeReserved: 0, effectiveAvailable: 4 },
			]);
			expect(
				await listActiveWorkResourceHolders(db, {
					orgId,
					poolIds: ["pool-gpu", "missing"],
					at,
				}),
			).toEqual([]);
		});

		it("stores attempt steps and messages and pages wait cursors identically", async () => {
			const attempt = { ...task, attemptId: taskAttempt, at };
			await appendWorkAttemptSteps(db, {
				...attempt,
				executor,
				steps: [{ seq: 1, at: 1, kind: "message", text: "Working" }],
			});
			const listed = await listWorkAttemptSteps(db, attempt);
			expect(listed.steps.map((step) => step.seq)).toEqual([1]);
			expect(listed.live).toBe(true);
			const { cursor } = await readWorkWaitPage(db, task);
			await sendWorkAttemptMessage(db, {
				...attempt,
				kind: "follow_up",
				body: "Please hurry",
				sender: { type: "user", id: "person" },
			});
			const { changes } = await readWorkWaitPage(db, { ...task, cursor });
			expect(changes).toContainEqual(
				expect.objectContaining({ kind: "message" }),
			);
		});

		it("lists attempts and live holders and reads approval proposals", async () => {
			const attempts = await listWorkItemAttempts(db, task);
			expect(attempts.data.map((attempt) => attempt.id)).toEqual([taskAttempt]);
			const { gates } = await readiness("task");
			expect(gates.find((gate) => gate.gate === "attempt")).toMatchObject({
				evaluation: "failed",
				detail: `Active attempt ${taskAttempt}`,
			});
			// Postgres aggregates an empty Attempt history to NULL, not [].
			await insertWork("unstarted");
			expect(await readiness("unstarted")).toMatchObject({
				workItemId: "unstarted",
			});
			expect((await preview("task"))?.code).toBe("already_running");

			const holder = { attemptId: taskAttempt, executorId: executor.id };
			const holders = (workItemIds?: string[]) =>
				listLiveWorkAttemptHolders(db, { orgId, workItemIds });
			expect((await holders()).get("task")).toMatchObject(holder);
			const scoped = await holders(["task", "unstarted"]);
			expect([...scoped.keys()]).toEqual(["task"]);
			expect(scoped.get("task")).toMatchObject(holder);
			expect((await holders(["unstarted"])).size).toBe(0);
			expect(
				await getWorkApprovalProposal(db, { orgId, proposalId: "missing" }),
			).toBeNull();
		});

		it("admits pinned Work only on the declared external session and leaves unpinned Work unchanged", async () => {
			await insertPrincipal("runner");
			await insertSessions("runner", [
				// An old runner still enrolled on the prior model.
				["old-session", "devin", "swe-1"],
				["new-session", "devin", "swe-2"],
				["codex-session", "codex", "swe-2"],
			]);
			await insertWork("pinned", {
				...runnable,
				metadata: {
					laneDispatch: { state: "ready", executor: "devin", model: "swe-2" },
				},
			});
			await insertWork("plain", runnable);
			const runner = (id: string, harness: string) => ({
				executorType: "external_agent" as const,
				executorId: "runner",
				executorSessionId: id,
				externalSessionKey: `${harness}:${id}`,
			});
			const blocked = "capability_blocked";
			for (const [workItemId, session, rejection] of [
				// The old enrolled session reports another model: fail closed.
				["pinned", runner("old-session", "devin"), blocked],
				// A different harness on the right model is still the wrong session.
				["pinned", runner("codex-session", "codex"), blocked],
				["pinned", runner("new-session", "devin"), undefined],
				// A tedi executor cannot satisfy an external-session pin.
				["pinned", {}, blocked],
				// A second Work with no pin admits the old session as before.
				["plain", runner("old-session", "devin"), undefined],
			] as const)
				expect((await preview(workItemId, session))?.code, workItemId).toBe(
					rejection,
				);
		});

		async function assignedLane(kind: string) {
			const principalId = `assignment-runner-${kind}`;
			const workItemId = `assigned-lane-${kind}`;
			const session = (harness: string) => {
				const sessionId = `${harness}-${principalId}`;
				return { sessionId, externalSessionKey: `${harness}:${sessionId}` };
			};
			const runner = { type: "external_agent" as const, id: principalId };
			await insertPrincipal(principalId);
			await insertSessions(
				principalId,
				["claude-code", "codex", "t3"].map(
					(harness) =>
						[session(harness).sessionId, harness, "fixture"] as const,
				),
			);
			await insertWork(workItemId, {
				...runnable,
				acceptanceContract: { version: 1, doneLooksLike: "Check the trees" },
				admissionSpecRevision: "assigned-to-codex",
				executorType: "external_agent",
				executorId: "codex",
				dispatchState: "ready",
			});
			const prepareAs = (
				harness: string,
				expectedAdmissionSpecRevision: string,
			) =>
				prepare(workItemId, {
					expectedAdmissionSpecRevision,
					executorType: runner.type,
					executorId: principalId,
					executorSessionId: session(harness).sessionId,
					externalSessionKey: session(harness).externalSessionKey,
				});
			const startAs = (harness: string, admission: Admission) =>
				start(workItemId, admission, { executor: runner, ...session(harness) });
			const items = coreTable(db, workItems);
			const setWork = (values: Partial<typeof workItems.$inferInsert>) =>
				db.update(items).set(values).where(eq(items.id, workItemId));
			return {
				workItemId,
				runner,
				session,
				prepare: prepareAs,
				startAs,
				setWork,
			};
		}

		it("keeps personal pins and admits a T3 session on a stored legacy model pin", async () => {
			const { session, prepare, startAs, setWork } = await assignedLane("pin");
			await expect(prepare("claude-code", "assigned-to-codex")).rejects.toThrow(
				"Work is assigned to codex; the verified session reports claude-code",
			);
			const stale = await prepare("codex", "assigned-to-codex");
			await setWork({
				executorId: "t3",
				metadata: {
					laneDispatch: { state: "ready", executor: "t3", model: "fixture" },
				},
				admissionSpecRevision: "reassigned-spec",
			});
			await expect(startAs("codex", stale)).rejects.toThrow();
			const started = await startAs(
				"t3",
				await prepare("t3", "reassigned-spec"),
			);
			expect(started.attempt.attemptNumber).toBe(1);
			expect(started.attempt.executorSessionId).toBe(session("t3").sessionId);
		});

		it("releases a Placement pick only when another verified harness wins a later Attempt", async () => {
			const lane = await assignedLane("placement");
			const stale = await lane.prepare("codex", "assigned-to-codex");
			const moved = await reassignIdleWork(db, {
				orgId,
				workItemId: lane.workItemId,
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
			await expect(lane.startAs("codex", stale)).rejects.toThrow();
			const revision = moved.admissionSpecRevision;
			await lane.setWork({
				metadata: { ...moved.metadata, onlyExecutor: true },
			});
			await expect(lane.prepare("codex", revision)).rejects.toThrow(
				`Work is assigned to ${moved.executorId}; the verified session reports codex`,
			);
			await lane.setWork({ metadata: moved.metadata });
			const prior = await lane.startAs(
				"t3",
				await lane.prepare("t3", revision),
			);
			await expect(lane.prepare("codex", revision)).rejects.toThrow(
				/active attempt/i,
			);
			await settleWorkItemAttempt(db, {
				orgId,
				workItemId: lane.workItemId,
				attemptId: prior.attempt.id,
				executor: lane.runner,
				...lane.session("t3"),
				outcome: "cancelled",
				settledAt: at,
			});
			const started = await lane.startAs(
				"codex",
				await lane.prepare("codex", revision),
			);
			expect(started.workItem.executorId).toBe("any-local");
			expect(started.attempt.executorSessionId).toBe(
				lane.session("codex").sessionId,
			);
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
					...task,
					kind: "stop",
					body: "",
					sender: executor,
					at,
				}),
			).resolves.toMatchObject({ kind: "stop", attemptId: taskAttempt });
			expect(await getScopedWorkItem(db, orgId, "task")).toMatchObject({
				dispatchState: "held",
				metadata: { laneDispatch: { reason: expect.stringContaining("stop") } },
			});
			const beat = await heartbeatWorkItemAttempt(db, {
				...task,
				attemptId: taskAttempt,
				executor,
				heartbeatAt: "2026-11-25T12:30:00.000Z",
				leaseTtlMs: 600_000,
			});
			expect(beat.expiresAt).toBe("2026-11-25T12:40:00.000Z");
		});

		it("tracks priced failures through an alert envelope and admits a retry above the limit", async () => {
			const workItemId = "cost-work";
			const NOW = "2026-10-01T12:00:00.000Z";
			await insertWork(workItemId, {
				...runnable,
				projectId: undefined,
				workKind: "coding",
				createdAt: NOW,
			});
			await ensureWorkCostAlertEnvelope(db, {
				...task,
				workItemId,
				now: NOW,
				expectedCostUsd: 2,
			});
			for (const [index, actual] of [5_000_000, null].entries()) {
				const now = `2026-10-01T1${index + 2}:00:00.000Z`;
				const admission = await prepare(workItemId, { now });
				const { attempt } = await start(workItemId, admission, {
					startedAt: now,
					metadata: { expectedCostUsd: 2, expectedCostSource: "measured" },
				});
				const result = await settleWorkItemAttempt(db, {
					orgId,
					workItemId,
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
				expect(result.attempt.metadata.costVariance).toBe(actual && 2.5);
			}
			const { data } = await listWorkBudgetEnvelopes(db, {
				orgId,
				scopeType: "work_item",
				scopeId: workItemId,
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
					.where(eq(comments.workItemId, workItemId)),
			).toEqual([
				{ body: expect.stringContaining("Work cost exceeded its alert limit") },
			]);
			const report = await summarizeWorkCostVariance(db, {
				orgId,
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
			expect(report.byAgentAndModelTruncated).toBe(false);
		});
	});
