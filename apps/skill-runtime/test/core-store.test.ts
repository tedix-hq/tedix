import {
	afterAll,
	beforeAll,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import { Database } from "bun:sqlite";
import { AsyncResource } from "node:async_hooks";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { coreTable } from "@tedix/db/core-store/client";
import * as coreStoreClient from "@tedix/db/core-store/client";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { isSkillRunWorkflowRetired } from "@tedix/db/queries/skill-runtime-fences/predicates";
import { listRuntimeGatewayApps } from "@tedix/db/queries/skill-runtime-store/gateway";
import { listSkillRunsForOrg } from "@tedix/db/queries/skill-runs/list";
import { and, eq } from "drizzle-orm";
import { apps } from "@tedix/db/schema/apps";
import { osGadgetExecutions } from "@tedix/db/schema/os-gadget-executions";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "@tedix/db/test/test-postgres";
import setupTestPostgres from "../../../packages/db/src/test/postgres-global-setup";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import {
	skillEntries,
	skillRuns,
	skillWorkflowSources,
	skillRunArtifacts,
	skillRunAdmissionDedup,
} from "@tedix/db/schema/cognitive";
import {
	claimSkillWorkflowAdmissionFence,
	getSkillWorkflowAdmissionFence,
	pruneSkillWorkflowAdmissionFences,
	releaseSkillWorkflowAdmissionFence,
} from "../src/db-admission";
import {
	clearSkillRunRestartIntent,
	createSkillRun,
	finalizeAbortedSkillRunRestart,
	getSkillRun,
	listNonTerminalRuns,
	loadSkillRunSnapshot,
	reconcileSkillRun,
	reserveSkillRunExecutionEpoch,
	touchSkillRunReconciled,
	updateSkillRunAfterControl,
} from "../src/db-runs";
import {
	getSkillRunArtifactInlineContent,
	getSkillRunArtifactStorageRow,
	insertSkillRunArtifactOnce,
	listWorkflowCallReceiptStorage,
} from "../src/db-artifacts";
import {
	resolveNamespaceSlugs,
	resolveSkillWorkflowMcpGateway,
} from "../src/db-mcp";
import {
	claimWorkflowApprovalDecision,
	finalizeWorkflowApprovalDecision,
} from "../src/workflow-approval";
import {
	getWorkflowExecutionEpochOutcome,
	hasWorkflowExecutionEpochStarted,
	recordWorkflowExecutionEpochOutcome,
	recordWorkflowExecutionEpochStarted,
} from "../src/workflow-execution-epoch";
import { encodeWorkflowArtifactPathSegment } from "../src/workflow-path";
import {
	abortAmbiguousWorkflowRestart,
	retireUnstartedWorkflowRestart,
} from "../src/workflow-restart";
import {
	bindWorkflowRestartExecutionEpoch,
	claimWorkflowRestart,
	finalizeWorkflowRestart,
	resolveAcceptedWorkflowRestart,
} from "../src/workflow-restart-receipt";

let workflowFactory: (input: {
	env: unknown;
	metadata: unknown;
	ctx: unknown;
}) => Promise<{ run(event: unknown, step: unknown): Promise<unknown> }>;
mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
mock.module("@cloudflare/dynamic-workflows", () => ({
	createDynamicWorkflowEntrypoint: (factory: typeof workflowFactory) => {
		workflowFactory = factory;
		return class {};
	},
	wrapWorkflowBinding: (binding: unknown) => binding,
}));
await import("../src/skill-workflow");
const { snapshotMatchesAdmission } = await import("../src/control-admission");

for (const store of ["d1", "postgres"] as const) {
	describe(`skill runtime core store: ${store}`, () => {
		let db: DbClient;
		let binding: D1Database;
		let legacySqlite: Database | undefined;
		let postgresEngine: PostgresTestEngine | undefined;
		let close: () => void | Promise<void>;
		let stopPostgres: (() => void) | undefined;
		const runtimeTables = [
			skillRuns,
			skillRunArtifacts,
			osGadgetExecutions,
			skillWorkflowSources,
		];
		const sqliteWith = (tables: readonly Parameters<typeof tableDdl>[0][]) => {
			const sqlite = new Database(":memory:");
			for (const table of tables)
				for (const ddl of tableDdl(table)) sqlite.exec(ddl);
			return sqlite;
		};
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = sqliteWith([
					apps,
					tedis,
					skillEntries,
					skillRunAdmissionDedup,
					...runtimeTables,
				]);
				sqlite.exec(
					"CREATE TABLE organizations(id TEXT PRIMARY KEY); CREATE TABLE memory_domains(id TEXT PRIMARY KEY); INSERT INTO organizations VALUES ('org'),('other');",
				);
				binding = createD1Facade(sqlite);
				db = createDbClient(binding);
				close = () => sqlite.close();
			} else {
				stopPostgres = await setupTestPostgres();
				const fixture = await createMigratedPostgres();
				db = fixture.db;
				postgresEngine = fixture.engine;
				// The separately owned epoch and runtime-pin helpers still use D1.
				legacySqlite = sqliteWith(runtimeTables);
				binding = createD1Facade(legacySqlite);
				close = fixture.close;
				await fixture.engine.exec(
					"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other');",
				);
			}
			await db.insert(coreTable(db, tedis)).values({
				id: "tedi",
				organizationId: "org",
				name: "Tedi",
				slug: "tedi",
			});
			await db.insert(coreTable(db, apps)).values({
				id: "gateway",
				organizationId: "org",
				name: "Gateway",
				slug: "org-unified",
				metadata: {
					mcpConfig: {
						aggregateApps: [{ slug: "example" }],
						authMode: "authenticated",
						codeMode: true,
						aggregateTedis: [{ slug: "tedi", namespace: "operator" }],
					},
				},
			});
			await db.insert(coreTable(db, skillEntries)).values({
				id: "skill",
				organizationId: "org",
				title: "Skill",
				content: "Procedure",
				slug: "skill",
				lifecycleState: "active",
			});
		}, 120_000);
		afterAll(async () => {
			try {
				await close?.();
			} finally {
				legacySqlite?.close();
				stopPostgres?.();
			}
		});

		const putArtifact = (
			runId: string,
			path: string,
			contentInline: string,
			outcome = "success",
			id = `${runId}:${path}`,
		) =>
			insertSkillRunArtifactOnce(db, {
				id,
				runId,
				path,
				mimeType: "application/json",
				sizeBytes: contentInline.length,
				contentInline,
				contentR2Key: null,
				sha256: null,
				attempt: 1,
				outcome,
			});
		const inlineJson = async (runId: string, path: string) =>
			JSON.parse((await getSkillRunArtifactInlineContent(db, runId, path))!);
		const runInput = (
			runId: string,
			patch: Partial<Parameters<typeof createSkillRun>[1]> = {},
		) => ({
			runId,
			skillId: "skill",
			tediId: "tedi",
			orgId: "org",
			workflowInstanceId: runId,
			params: {},
			workflowSource: "export default {}",
			skillDoc: "Procedure",
			skillRevision: 1,
			runtimeEnvironment: "development" as const,
			capabilityManifest: {},
			...patch,
		});
		type RunPatch = Partial<typeof skillRuns.$inferInsert>;
		const seedRun = (id: string, patch: RunPatch = {}) =>
			db.insert(coreTable(db, skillRuns)).values({
				id,
				organizationId: "org",
				skillId: "skill",
				tediId: "tedi",
				workflowInstanceId: id,
				runtimeEnvironment: "development",
				status: "running",
				...patch,
			});
		const setRun = (id: string, patch: RunPatch) => {
			const runs = coreTable(db, skillRuns);
			return db.update(runs).set(patch).where(eq(runs.id, id));
		};
		const artifactRow = async (runId: string, path: string) => {
			const t = coreTable(db, skillRunArtifacts);
			const [row] = await db
				.select({ outcome: t.outcome, sha256: t.sha256 })
				.from(t)
				.where(and(eq(t.runId, runId), eq(t.path, path)));
			return row ?? null;
		};
		const outcomeOf = async (runId: string, path: string) =>
			(await artifactRow(runId, path))?.outcome;
		const sealed = async (runId: string, path: string) =>
			expect((await artifactRow(runId, path))?.sha256).toMatch(
				/^[0-9a-f]{64}$/,
			);
		const startEpoch = (runId: string, executionEpoch: number) =>
			recordWorkflowExecutionEpochStarted({ db, runId, executionEpoch });
		const retired = (runId: string) => isSkillRunWorkflowRetired(db, runId);
		const rejects = (promise: Promise<unknown>, error: RegExp | string) =>
			expect(promise).rejects.toThrow(error);
		// A retired instance refuses later epoch starts, outcomes and restarts.
		const expectRetired = async (runId: string) => {
			expect(await retired(runId)).toBe(true);
			const refused = "WORKFLOW_INSTANCE_RETIRED";
			const next = { db, runId, executionEpoch: 1 };
			await rejects(recordWorkflowExecutionEpochStarted(next), refused);
			const failed = { ...next, outcome: "failed" as const };
			await rejects(recordWorkflowExecutionEpochOutcome(failed), refused);
			const late = { db, runId, restartId: "late" };
			await rejects(claimWorkflowRestart(late), /permanently retired/);
		};
		const claimBoundRestart = async (
			request: Parameters<typeof claimWorkflowRestart>[0],
			beforeBind?: () => Promise<void>,
		) => {
			const claim = await claimWorkflowRestart(request);
			if (claim.deduplicated) throw new Error("expected a fresh claim");
			await beforeBind?.();
			const bind = () =>
				bindWorkflowRestartExecutionEpoch({
					db,
					runId: request.runId,
					path: claim.path,
					pendingContent: claim.pendingContent,
					executionEpoch: 1,
				});
			return { ...claim, bind, bound: await bind() };
		};
		const restartPath = (kind: string) =>
			`controls/${kind}/${encodeWorkflowArtifactPathSegment("restart-1")}.json`;
		const seedAcceptedRestart = async (runId: string) => {
			await seedRun(runId, {
				executionEpoch: 1,
				restartRequestedAt: "2026-11-27T00:00:00.000Z",
				restartCommandId: "restart-1",
				status: "queued",
			});
			await putArtifact(
				runId,
				restartPath("restarts"),
				JSON.stringify({
					restartId: "restart-1",
					request: { from: null },
					status: "accepted",
					executionEpoch: 1,
					updatedAt: "2026-11-27T00:00:00.000Z",
				}),
			);
		};

		test("seals grounding and terminal evidence across detached Workflow callbacks", async () => {
			const engine = new AsyncResource("workflow-engine");
			const closeStepStore = mock(async () => {});
			const createStore = spyOn(
				coreStoreClient,
				"createCoreStore",
			).mockResolvedValue({ db, close: closeStepStore });
			let failTenant = false;
			const run = async () => {
				if (failTenant) throw new Error("tenant failed");
				return { saved: true };
			};
			const env = {
				CORE_STORE: store,
				DB: binding,
				ENVIRONMENT: "production",
				PLATFORM_SERVICE_TOKEN: "example-token",
				WORKER_VERSION: { id: "example-version" },
				SKILL_ARTIFACTS: {},
				LOADER: { get: () => ({ getEntrypoint: () => ({ run }) }) },
			};
			try {
				for (const outcome of ["completed", "failed"] as const) {
					failTenant = outcome === "failed";
					const runId = `detached-${outcome}`;
					const input = runInput(runId, {
						runtimeEnvironment: "production",
						capabilityManifest: {
							mcp: {},
							network: false,
							rationale: { mode: "off" },
							expectedAnnotations: { destructive: false, readOnly: false },
							grounding: { required: true, minCausalScore: 1, enforce: "warn" },
						},
					});
					await createSkillRun(db, input);
					if (store === "postgres")
						await createSkillRun(createDbClient(binding), input);
					await putArtifact(runId, "factory/context.json", "null");
					const workflow = await workflowFactory({
						env,
						metadata: { runId, skillId: "skill", tediId: "tedi", orgId: "org" },
						ctx: {
							exports: new Proxy({}, { get: () => () => ({}) }),
							waitUntil: () => {},
						},
					});
					const steps: string[] = [];
					const before = closeStepStore.mock.calls.length;
					const result = workflow.run(
						{},
						{
							do(name: string, ...args: unknown[]) {
								steps.push(name);
								return engine.runInAsyncScope(() => {
									if (store === "postgres")
										expect(() => coreDb(env)).toThrow(
											"requires a withCoreStore scope",
										);
									return (args.at(-1) as () => unknown)();
								});
							},
						},
					);
					if (failTenant) await expect(result).rejects.toThrow("tenant failed");
					else await expect(result).resolves.toEqual({ saved: true });
					expect(steps).toEqual(
						failTenant
							? ["tedix epoch 0 failed fence"]
							: [
									"tedix epoch 0 tool refusal check",
									"tedix epoch 0 grounding policy",
									"tedix epoch 0 completed fence",
								],
					);
					if (store === "postgres")
						expect(closeStepStore.mock.calls.length - before).toBe(
							steps.length,
						);
					expect(
						await withCoreStore(env, () =>
							getWorkflowExecutionEpochOutcome(binding, runId, 0),
						),
					).toMatchObject({ outcome });
					if (!failTenant)
						expect(
							await inlineJson(runId, "evidence/policy.json"),
						).toMatchObject({ verdict: "warn" });
				}
			} finally {
				createStore.mockRestore();
				engine.emitDestroy();
			}
		});

		test("pins source consent independently of caller params", async () => {
			const resourceAccessEnvelope = {
				version: 1 as const,
				sources: [
					{
						workspaceResourceId: "resource",
						workspaceId: "workspace",
						providerId: "google",
						resourceType: "calendar",
						providerResourceId: "calendar-a",
						connectionScope: "user" as const,
						personalOwnerUserId: "owner",
						connectionInstanceId: "connection",
						delegationId: "delegation",
						requiredScopes: ["read"],
						operations: ["read"],
						toolIds: ["list_events"],
					},
				],
			};
			const input = {
				...runInput("source-consent"),
				runtimeEnvironment: "production" as const,
				skillSlug: "calendar",
				certification: true,
				createdBy: "user:owner",
				params: {
					_tedixContext: {
						resourceAccessEnvelope: { version: 1, sources: [] },
					},
				},
				resourceAccessEnvelope,
			};
			await createSkillRun(db, input);
			expect(await loadSkillRunSnapshot(db, input.runId)).toMatchObject({
				params: input.params,
				resourceAccessEnvelope,
				certification: true,
				createdBy: "user:owner",
			});
			const createStore = spyOn(
				coreStoreClient,
				"createCoreStore",
			).mockResolvedValue({ db, close: async () => {} });
			try {
				await withCoreStore({ CORE_STORE: store, DB: binding }, async () => {
					const matches = (changes: Partial<typeof input> = {}) =>
						snapshotMatchesAdmission(
							binding,
							{ ...input, ...changes },
							input.runId,
							input.runtimeEnvironment,
						);
					expect(await matches()).toBe(true);
					expect(await matches({ certification: false })).toBe(false);
					expect(await matches({ createdBy: "user:other" })).toBe(false);
				});
			} finally {
				createStore.mockRestore();
			}
		});

		test("pins snapshots, fences restarts and seals organization-scoped receipts", async () => {
			const pinned = {
				params: { nested: { enabled: true } },
				skillRevision: 3,
				capabilityManifest: { network: false },
				certification: true,
			};
			await createSkillRun(db, runInput("run", pinned));
			expect(await loadSkillRunSnapshot(db, "run")).toMatchObject({
				...pinned,
				workflowSource: "export default {}",
			});
			const control = (expectedExecutionEpoch: number, intent: boolean) =>
				updateSkillRunAfterControl(db, "run", "queued", {
					restart: true,
					...(intent
						? { requireRestartIntent: true }
						: { requireAdmissionMarker: true }),
					expectedExecutionEpoch,
				});
			expect(await control(0, false)).toBe(true);
			const failed = {
				status: "failed" as const,
				startedAt: "2026-12-05T07:00:00Z",
				completedAt: "2026-12-05T07:25:00Z",
				error: "Request timed out after 15000ms",
			};
			const reserve = (epoch: number, id: string, history?: typeof failed) =>
				reserveSkillRunExecutionEpoch(db, "run", epoch, id, history);
			expect(await reserve(0, "a", failed)).toBe(1);
			expect(
				await reserve(0, "racing", { ...failed, error: "wrong error" }),
			).toBeNull();
			expect(await inlineJson("run", "epochs/0/history.json")).toEqual(failed);
			expect([
				await control(0, true),
				await control(1, true),
				await clearSkillRunRestartIntent(db, "run", 0),
				await clearSkillRunRestartIntent(db, "run", 1),
			]).toEqual([false, true, false, true]);
			expect(
				await reconcileSkillRun(db, "run", {
					status: "paused",
					result: { retained: true },
					expectedExecutionEpoch: 1,
				}),
			).toBe(true);
			expect(await getSkillRun(db, "run", "development")).toMatchObject({
				executionEpoch: 1,
				status: "paused",
			});
			expect(await getSkillRun(db, "run", "production")).toBeNull();
			const runs = coreTable(db, skillRuns);
			const stored = () =>
				db
					.select({ result: runs.result, reconciled: runs.lastReconciledAt })
					.from(runs)
					.where(eq(runs.id, "run"));
			expect(
				await listSkillRunsForOrg(db, "org", "development", {
					status: "failed",
					matchPreviousEpochs: true,
				}),
			).toContainEqual(
				expect.objectContaining({ id: "run", executionEpoch: 1 }),
			);
			await touchSkillRunReconciled(db, "run", 0);
			expect(await stored()).toEqual([
				{ result: { retained: true }, reconciled: null },
			]);
			await touchSkillRunReconciled(db, "run", 1);
			expect(
				(await listNonTerminalRuns(db, "development")).map((row) => row.runId),
			).toEqual(["run"]);

			const path = "epochs/1/steps/1/calls/1.json";
			// A case-insensitive path match must not list the upper-case row.
			expect([
				await putArtifact("run", path, "{}", "success", "receipt"),
				await putArtifact("run", path.toUpperCase(), "{}"),
				await putArtifact("run", path, "changed", "success", "dup"),
			]).toEqual([true, true, false]);
			// Immutable replay callers read the original row's ID and size.
			expect(
				await getSkillRunArtifactStorageRow(db, "run", path),
			).toMatchObject({ id: "receipt", size_bytes: 2 });
			const receipts = (orgId: string, epoch: number) =>
				listWorkflowCallReceiptStorage(db, orgId, "run", epoch, "");
			expect(await receipts("org", 1)).toEqual([
				{ path, content_inline: "{}", content_r2_key: null },
			]);
			expect(await receipts("other", 1)).toEqual([]);
			expect(await receipts("org", 0)).toEqual([]);

			expect(await reserve(1, "abort")).toBe(2);
			expect([
				await finalizeAbortedSkillRunRestart(db, "run", 2, "wrong"),
				await finalizeAbortedSkillRunRestart(db, "run", 2, "abort"),
			]).toEqual([false, true]);
			expect(await loadSkillRunSnapshot(db, "run")).toBeNull();
			expect(await reserve(2, "retired")).toBeNull();
		});

		test("admits one deduplicated run and preserves newer claims", async () => {
			const claim = {
				fingerprint: "fingerprint",
				candidateRunId: "one",
				now: "2026-11-27T00:00:00.000Z",
				expiresAt: "2026-11-27T00:01:00.000Z",
			};
			const fence = () => getSkillWorkflowAdmissionFence(db, claim.fingerprint);
			expect(await claimSkillWorkflowAdmissionFence(db, claim)).toMatchObject({
				run_id: "one",
			});
			const second = { ...claim, candidateRunId: "two" };
			expect(await claimSkillWorkflowAdmissionFence(db, second)).toBeNull();
			expect(
				await claimSkillWorkflowAdmissionFence(db, {
					...second,
					now: claim.expiresAt,
					expiresAt: "2026-11-27T00:02:00.000Z",
				}),
			).toMatchObject({ run_id: "two" });
			await releaseSkillWorkflowAdmissionFence(db, {
				fingerprint: claim.fingerprint,
				runId: "one",
			});
			expect(await fence()).toMatchObject({ run_id: "two" });
			await pruneSkillWorkflowAdmissionFences(db, "2026-11-27T00:03:00.000Z");
			expect(await fence()).toBeNull();
		});

		test("resolves the owning gateway without crossing organizations", async () => {
			const missing = Array.from({ length: 120 }, (_, i) => `missing-${i}`);
			expect(
				await resolveNamespaceSlugs(db, [...missing, "org-unified"]),
			).toEqual({ "org-unified": "org-unified" });
			expect(await resolveSkillWorkflowMcpGateway(db, "org", "tedi")).toEqual({
				slug: "org-unified",
				tediNamespace: "operator",
			});
			expect(
				await resolveSkillWorkflowMcpGateway(db, "other", "tedi"),
			).toBeNull();
		});

		test("caps the gateway app list in ascending slug order", async () => {
			const slugs = Array.from(
				{ length: 502 },
				(_, index) => `test-app-${String(index).padStart(3, "0")}`,
			);
			const fixtures = slugs.toReversed().map((slug) => ({
				id: slug,
				organizationId: "other",
				name: slug,
				slug,
			}));
			const table = coreTable(db, apps);
			const batchSize = 10; // Keep inserts, including bound defaults, under D1's limit.
			for (let start = 0; start < fixtures.length; start += batchSize) {
				await db.insert(table).values(fixtures.slice(start, start + batchSize));
			}

			const rows = await listRuntimeGatewayApps(db, "other");
			expect(rows.map((row) => row.slug)).toEqual(slugs.slice(0, 500));
		});

		test("fences epoch start and outcome until the run is retired", async () => {
			await seedRun("epoch-run");
			await startEpoch("epoch-run", 0);
			await startEpoch("epoch-run", 0);
			// Evidence for epoch 0 is not read back for epoch 1.
			const at = (fn: (d: DbClient, id: string, e: number) => unknown) =>
				Promise.all([0, 1].map((epoch) => fn(db, "epoch-run", epoch)));
			expect(await at(hasWorkflowExecutionEpochStarted)).toEqual([true, false]);
			await sealed("epoch-run", "epochs/0/started.json");

			const record = (outcome: "completed" | "failed", fingerprint: string) =>
				recordWorkflowExecutionEpochOutcome({
					db,
					runId: "epoch-run",
					executionEpoch: 0,
					outcome,
					terminalFingerprint: fingerprint,
				});
			await record("completed", "out");
			await record("completed", "out");
			const conflict = "WORKFLOW_EPOCH_OUTCOME_CONFLICT";
			await rejects(record("completed", "other"), conflict);
			await rejects(record("failed", "out"), conflict);
			expect(await at(getWorkflowExecutionEpochOutcome)).toEqual([
				{ outcome: "completed", terminalFingerprint: "out" },
				null,
			]);

			// Only the exact legacy markers retire; near misses stay enterable.
			for (const error of ["REVOKED_TOKEN_REFRESH_FAILED", "revoked: x"]) {
				await setRun("epoch-run", { error });
				expect(await retired("epoch-run")).toBe(false);
			}
			for (const error of ["REVOKED", "REVOKED: privacy cleanup"]) {
				await setRun("epoch-run", { error });
				await expectRetired("epoch-run");
			}
			await setRun("epoch-run", {
				error: null,
				workflowRetiredAt: "2026-11-27T00:00:00.000Z",
			});
			await expectRetired("epoch-run");
		});

		test("reserves, accepts and operator-aborts restart receipts", async () => {
			await seedRun("restart-run");
			// Non-JSON restart content is ignored by the JSON-guarded retirement read.
			const malformed = "controls/restarts/malformed.json";
			await putArtifact("restart-run", malformed, "not json", "pending");
			expect(await retired("restart-run")).toBe(false);
			const request = {
				db,
				runId: "restart-run",
				restartId: "operator/restart 1",
				from: { name: "publish", count: 2, type: "do" as const },
			};
			// A retry between claim and epoch bind is refused as in flight.
			const claim = await claimBoundRestart(request, async () => {
				await rejects(claimWorkflowRestart(request), /ambiguous or in-flight/);
			});
			await rejects(claim.bind(), /changed before its execution epoch/);
			await finalizeWorkflowRestart({
				...request,
				path: claim.path,
				pendingContent: claim.bound,
				result: { status: "accepted", executionEpoch: 1 },
			});
			expect(await outcomeOf("restart-run", claim.path)).toBe("success");
			const accepted = (executionEpoch: number) =>
				resolveAcceptedWorkflowRestart({
					db,
					runId: "restart-run",
					executionEpoch,
					executionEpochStarted: false,
				});
			expect([await accepted(1), await accepted(2)]).toEqual([
				expect.objectContaining({ status: "accepted", executionEpoch: 1 }),
				null,
			]);
			expect((await claimWorkflowRestart(request)).deduplicated).toBe(true);

			// An unknown delivery whose epoch never started is operator-aborted,
			// which permanently retires the instance.
			await seedRun("abort-run");
			const abort = {
				db,
				runId: "abort-run",
				restartId: "abort",
				executionEpoch: 1,
				reason: "verified",
			};
			const abortClaim = await claimBoundRestart(abort);
			await finalizeWorkflowRestart({
				...abort,
				path: abortClaim.path,
				pendingContent: abortClaim.bound,
				result: { status: "unknown", executionEpoch: 1 },
			});
			expect([
				await abortAmbiguousWorkflowRestart(abort),
				await abortAmbiguousWorkflowRestart({ ...abort, dedupeOnly: true }),
			]).toEqual([{ deduplicated: false }, { deduplicated: true }]);
			expect(await outcomeOf("abort-run", abortClaim.path)).toBe("failure");
			expect(
				(await getSkillRun(db, "abort-run", "development"))?.workflowRetiredAt,
			).toBeNull();
			await expectRetired("abort-run");

			// Epoch start evidence blocks an abort of the same reserved epoch.
			await seedRun("started-run");
			const started = { ...abort, runId: "started-run", restartId: "started" };
			await claimBoundRestart(started);
			await startEpoch("started-run", 1);
			await rejects(abortAmbiguousWorkflowRestart(started), /receipt changed/);
			expect(await retired("started-run")).toBe(false);
		});

		test("retires an unstarted accepted restart atomically", async () => {
			const tombstone = restartPath("restart-retirements");
			await seedAcceptedRestart("retire-run");
			const input = {
				db,
				runId: "retire-run",
				organizationId: "org",
				runtimeEnvironment: "development",
				restartId: "restart-1",
				executionEpoch: 1,
				reason: "Retire only.",
				engine: { status: "errored", observedAt: "2026-11-27T00:01:00.000Z" },
			};
			type RetireInput = Parameters<typeof retireUnstartedWorkflowRestart>[0];
			const retire = (patch: Partial<RetireInput> = {}) =>
				retireUnstartedWorkflowRestart({ ...input, ...patch });
			const unclaimed = /no retirement was claimed/;
			await rejects(retire({ organizationId: "other" }), unclaimed);
			expect((await retire()).deduplicated).toBe(false);
			await sealed("retire-run", tombstone);
			expect((await retire({ engine: null })).deduplicated).toBe(true);
			await expectRetired("retire-run");

			// Start evidence wins the race: no tombstone and no evidence row.
			await seedAcceptedRestart("raced-run");
			await startEpoch("raced-run", 1);
			await rejects(retire({ runId: "raced-run" }), unclaimed);
			expect(await retired("raced-run")).toBe(false);
			expect(await artifactRow("raced-run", tombstone)).toBeNull();

			if (postgresEngine) {
				await seedAcceptedRestart("failed-retirement");
				await postgresEngine.exec(`
					CREATE FUNCTION fail_test_retirement() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN
						IF NEW.run_id = 'failed-retirement' AND NEW.path LIKE 'controls/restart-retirements/%' THEN
							RAISE EXCEPTION 'injected receipt failure';
						END IF;
						RETURN NEW;
					END $$;
					CREATE TRIGGER fail_test_retirement BEFORE INSERT ON skill_run_artifacts
					FOR EACH ROW EXECUTE FUNCTION fail_test_retirement();
				`);
				await expect(retire({ runId: "failed-retirement" })).rejects.toThrow(
					"injected receipt failure",
				);
				expect(await retired("failed-retirement")).toBe(false);
				expect(await artifactRow("failed-retirement", tombstone)).toBeNull();
			}
		});

		test("reserves and settles one approval decision per active epoch", async () => {
			await seedRun("approval-run");
			const decision = {
				db,
				runId: "approval-run",
				executionEpoch: 0,
				approvalId: "approval 1",
				decision: "approved" as const,
				reason: "verified",
				payload: { reviewer: "operator" },
			};
			const claimRejects = (patch: Partial<typeof decision>, e: RegExp) =>
				rejects(claimWorkflowApprovalDecision({ ...decision, ...patch }), e);
			const claim = await claimWorkflowApprovalDecision(decision);
			expect(claim.deduplicated).toBe(false);
			await claimRejects({ reason: "different" }, /different decision/);
			await claimRejects({}, /ambiguous or in-flight/);
			await claimRejects({ executionEpoch: 1 }, /epoch is not active/);
			const settle = {
				...decision,
				path: claim.path,
				requestDigest: claim.requestDigest,
				pendingContent: claim.pendingContent!,
				delivered: true,
			};
			await finalizeWorkflowApprovalDecision(settle);
			await finalizeWorkflowApprovalDecision(settle);
			expect(await outcomeOf("approval-run", claim.path)).toBe("success");
			await expect(
				finalizeWorkflowApprovalDecision({ ...settle, delivered: false }),
			).rejects.toThrow(/receipt changed/);
			expect((await claimWorkflowApprovalDecision(decision)).deduplicated).toBe(
				true,
			);

			await setRun("approval-run", { status: "completed" });
			await claimRejects({ approvalId: "approval 2" }, /epoch is not active/);
			await setRun("approval-run", {
				status: "running",
				error: "REVOKED: cleanup",
			});
			await claimRejects({ approvalId: "approval 3" }, /permanently retired/);
		});
	});
}
