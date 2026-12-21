import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	autoDelistStaleCatalogAppsWithStats,
	autoDisableDeadMcpCatalogApps,
	autoHideUnhealthyCatalogApps,
	getStaleUnhealthyAppCount,
} from "@tedix/db/queries/catalog/scheduled-maintenance";
import { getPlatformCronCheckpoint } from "@tedix/db/queries/platform-cron-executions/checkpoints";
import { listOrgIdsWithOpenWorkItems } from "@tedix/db/queries/work-graph-steward";
import { settleLapsedChecks } from "@tedix/db/queries/work-items/lapsed-check-settlement";
import {
	migratedCoreDatabase,
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../test/core-postgres";
import {
	runRetentionMaintenance,
	runRetentionSteps,
} from "./retention-maintenance";
import { catalogRetentionSteps } from "./retention-steps-catalog";
import { runtimeRetentionSteps } from "./retention-steps-runtime";

// Keep real cost storage and one operational expiry as the behavioral control.
vi.mock("@tedix/db/queries/catalog/maintenance", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@tedix/db/queries/catalog/maintenance")
		>();
	return {
		...actual,
		deleteOldCatalogChanges: vi.fn().mockResolvedValue(0),
		deleteOldToolTests: vi.fn().mockResolvedValue(0),
		deleteOldCronExecutions: vi.fn().mockResolvedValue(0),
		deleteOldSkillUsageEvents: vi.fn().mockResolvedValue(0),
		deleteOldRuntimeSubmissions: vi.fn().mockResolvedValue(0),
		deleteOldLearningInteractionEvents: vi.fn().mockResolvedValue(0),
		deleteOldHarnessEvalResults: vi.fn().mockResolvedValue(0),
		deleteOldHarnessEvalRuns: vi.fn().mockResolvedValue(0),
		deleteOldTraceBundles: vi.fn().mockResolvedValue(0),
	};
});
vi.mock("@tedix/db/queries/tedi-runtime-records", () => ({
	cleanupOldSnapshots: vi.fn().mockResolvedValue(0),
}));
vi.mock("@tedix/db/queries/platform-cron-executions/executions", () => ({
	terminalizeAbandonedPlatformCronExecutions: vi.fn().mockResolvedValue(0),
}));
vi.mock("@tedix/db/queries/platform-cron-executions/checkpoints", () => ({
	getPlatformCronCheckpoint: vi.fn().mockResolvedValue(null),
	putPlatformCronCheckpoint: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tedix/db/queries/graph-projection/prune", () => ({
	pruneAcknowledgedGraphProjectionEvents: vi.fn().mockResolvedValue(0),
}));
vi.mock("@tedix/db/queries/catalog/drift-reports", () => ({
	deleteOldDriftReports: vi.fn().mockResolvedValue(0),
}));
vi.mock("@tedix/db/queries/catalog/vendor-shadow-refresh", () => ({
	refreshCatalogShadowedVariants: vi
		.fn()
		.mockResolvedValue({ flagged: 0, cleared: 0 }),
}));
vi.mock("@tedix/db/queries/catalog/scheduled-maintenance", () => ({
	getStaleUnhealthyAppCount: vi.fn().mockResolvedValue(0),
	autoDisableDeadMcpCatalogApps: vi.fn().mockResolvedValue({ disabled: 0 }),
	autoHideUnhealthyCatalogApps: vi.fn().mockResolvedValue(0),
	autoDelistStaleCatalogAppsWithStats: vi
		.fn()
		.mockResolvedValue({ delisted: 0, skippedProtected: 0 }),
}));
vi.mock("@tedix/db/queries/rationale-records/writes", () => ({
	closeStalePendingRationaleRecords: vi.fn().mockResolvedValue(0),
}));
vi.mock("@tedix/db/queries/skill-draft-sweep", () => ({
	sweepExpiredDraftSkills: vi
		.fn()
		.mockResolvedValue({ archived: 0, entries: [] }),
}));
vi.mock("@tedix/db/queries/cognitive/skill-improvement-cleanup", () => ({
	sweepAbandonedSkillImprovements: vi
		.fn()
		.mockResolvedValue({ removedIds: [] }),
}));
vi.mock("@tedix/db/queries/fact-lifecycle", () => ({
	FACT_TTL_SWEEP_HOMEOSTAT_MAX_BATCHES_PER_ORG: 10,
	sweepExpiredProbationFacts: vi.fn().mockResolvedValue({ archivedIds: [] }),
}));
vi.mock("@tedix/db/queries/flywheel/cron-darkness", () => ({
	findDarkCognitiveCrons: vi.fn().mockResolvedValue([]),
}));
vi.mock("@tedix/db/queries/flywheel/cron-darkness-alerts", () => ({
	upsertCronDarknessWorkItems: vi
		.fn()
		.mockResolvedValue({ sourceIntentIds: [] }),
}));
vi.mock("@tedix/db/queries/work-graph-steward", () => ({
	listOrgIdsWithOpenWorkItems: vi.fn().mockResolvedValue([]),
	runWorkGraphSteward: vi.fn().mockResolvedValue({}),
}));
vi.mock("@tedix/db/queries/work-items/hand-in", () => ({
	recordOverdueWorkReviews: vi.fn().mockResolvedValue(0),
}));
vi.mock("@tedix/db/queries/work-items/lapsed-check-settlement", () => ({
	settleLapsedChecks: vi.fn().mockResolvedValue(0),
}));
vi.mock("@tedix/db/queries/work-items/run-question-routing", () => ({
	reconcileUnassignedRunQuestions: vi.fn().mockResolvedValue(0),
	rerouteOwnerRunQuestions: vi.fn().mockResolvedValue(0),
}));
beforeEach(() => {
	for (const level of ["log", "warn", "error"] as const)
		vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
});

const coreEnv = (core: { url: string }, bindings: object = {}) =>
	({
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: core.url,
		...bindings,
	}) as unknown as CloudflareEnv;

const scheduledDate = new Date("2026-09-21T03:00:00Z");
const event = { scheduledTime: scheduledDate.getTime() } as ScheduledController;
/** Call inside the core scope: steps keep the scope's client. */
const stepContext = (env: CloudflareEnv) => ({
	env,
	event,
	runId: "retention-test",
	db: coreDb(env),
	scheduledDate,
});
const runMaintenance = (core: { url: string }) => {
	const env = coreEnv(core, {
		R2_BUCKET: {
			list: vi.fn().mockResolvedValue({ objects: [], truncated: false }),
			delete: vi.fn(),
		},
		CATALOG_INTEGRITY_WORKFLOW: {
			create: vi.fn().mockResolvedValue({ id: "integrity" }),
		},
	});
	return withCoreStore(env, () =>
		runRetentionMaintenance(env, event, "retention-test", 0),
	);
};

describe("nightly kernel tool result cleanup", () => {
	it.each([
		{ name: "drains all three batches", deadlineReached: false, deleted: 120 },
		{ name: "stops at the deadline", deadlineReached: true, deleted: 50 },
	])("$name", async ({ deadlineReached, deleted }) => {
		const core = await migratedCoreFixture();
		await seedCoreOrganizations(core.db, "org");
		const rows = async (sql: string) => (await core.engine.query(sql)).rows;
		const insert = (id: string, expiresAt: string) =>
			core.engine.query(
				`INSERT INTO kernel_tool_results
			(id, organization_id, conversation_id, source_kind, source_id, object_key,
			 sha256, byte_size, created_at, expires_at)
			VALUES ($1, 'org', 'conversation', 'direct_read', $1, $1, 'digest', 1,
			        '2026-09-19T00:00:00.000Z', $2)`,
				[id, expiresAt],
			);
		for (let index = 0; index < 120; index++)
			await insert(`expired-${index}`, "2026-09-20T00:00:00.000Z");
		await insert("fresh", "2026-09-22T00:00:00.000Z");

		const deadlineMs = scheduledDate.getTime() + 60_000;
		const clock = vi
			.spyOn(Date, "now")
			.mockReturnValue(scheduledDate.getTime());
		const deleteObject = vi.fn(async () => {
			if (deadlineReached && deleteObject.mock.calls.length === 50)
				clock.mockReturnValue(deadlineMs);
		});
		const env = coreEnv(core, { TEDI_R2_BUCKET: { delete: deleteObject } });

		expect(
			await withCoreStore(env, () =>
				runtimeRetentionSteps(stepContext(env))
					.receiptsAndResults.find(({ id }) => id === "kernel-tool-results")!
					.run({ deadlineMs }),
			),
		).toEqual({
			kernelToolResultsDeleted: deleted,
		});
		expect(deleteObject).toHaveBeenCalledTimes(deleted);
		expect(await rows("SELECT id FROM kernel_tool_results")).toHaveLength(
			121 - deleted,
		);
		expect(
			await rows("SELECT id FROM kernel_tool_results WHERE id = 'fresh'"),
		).toEqual([{ id: "fresh" }]);
	});
});

describe("scheduled usage evidence retention", () => {
	it("retains aged unpriced, failed and priced calls while expiring operational health history", async () => {
		const core = await migratedCoreFixture();
		await seedCoreOrganizations(core.db, "org");
		const rows = async (sql: string) => (await core.engine.query(sql)).rows;
		await core.engine.exec(`INSERT INTO api_key_usage_receipts VALUES
			('aged-receipt', 'batch', '2026-08-01T00:00:00.000Z'),
			('recent-receipt', 'batch', '2026-09-20T00:00:00.000Z')`);
		// Receipts only: the gadget and its workspace play no part in retention.
		await seedUnchecked(
			core.engine,
			`INSERT INTO os_gadget_state_mutations
			(organization_id, gadget_id, idempotency_key, digest, status, created_at) VALUES
			('org', 'gadget', 'old-applied', 'a', 'applied', '2026-08-22T02:59:59.999Z'),
			('org', 'gadget', 'old-conflict', 'b', 'conflict', '2026-08-01T00:00:00.000Z'),
			('org', 'gadget', 'old-pending', 'c', 'pending', '2026-08-01T00:00:00.000Z'),
			('org', 'gadget', 'at-cutoff', 'd', 'applied', '2026-08-22T03:00:00.000Z')`,
		);
		await core.engine.exec(
			"INSERT INTO catalog.app_catalog (id, name, connector_type, last_synced_at) VALUES ('app', 'App', 'mcp', '2026-09-01T00:00:00.000Z')",
		);
		// Health history and call costs age against the wall clock.
		const old = new Date(Date.now() - 60 * 86_400_000).toISOString();
		const recent = new Date().toISOString();
		const insertCost = (
			id: string,
			timestamp: string,
			cost: number,
			success: boolean,
			quality: string,
		) =>
			core.engine.query(
				`INSERT INTO tedi_call_costs (id, gateway_log_id, gateway_id, snapshot_at, created_at, model, provider, input_tokens, output_tokens, total_tokens, estimated_cost_usd, success, data_quality) VALUES ($1, $1, 'gateway', $2, $2, 'unresolved-model', 'azure-openai', 100, 20, 120, $3, $4, $5)`,
				[id, timestamp, cost, success, quality],
			);
		for (const [age, timestamp] of [
			["old", old],
			["recent", recent],
		] as const) {
			await insertCost(`ok-${age}`, timestamp, 0.5, true, "ok");
			await insertCost(
				`unpriced-${age}`,
				timestamp,
				0,
				true,
				"quarantined_no_pricing",
			);
			await insertCost(
				`failed-${age}`,
				timestamp,
				0,
				false,
				"quarantined_failed",
			);
			await core.engine.query(
				"INSERT INTO catalog.app_catalog_health_history (id, catalog_app_id, checked_at, status) VALUES ($1, 'app', $2, 'healthy')",
				[age, timestamp],
			);
		}
		const costsBefore = await rows("SELECT * FROM tedi_call_costs ORDER BY id");
		expect(costsBefore).toHaveLength(6);

		const result = await runMaintenance(core);

		// Every step runs against the migrated schema, not only the seeded ones.
		expect(result).toMatchObject({
			stepsFailed: 0,
			healthHistoryDeleted: 1,
			apiKeyUsageReceiptsDeleted: 1,
			gadgetStateMutationReceiptsDeleted: 2,
		});
		expect(
			await rows("SELECT id FROM catalog.app_catalog_health_history"),
		).toEqual([{ id: "recent" }]);
		expect(await rows("SELECT id FROM api_key_usage_receipts")).toEqual([
			{ id: "recent-receipt" },
		]);
		expect(
			await rows(
				"SELECT idempotency_key FROM os_gadget_state_mutations ORDER BY idempotency_key",
			),
		).toEqual([
			{ idempotency_key: "at-cutoff" },
			{ idempotency_key: "old-pending" },
		]);
		expect(await rows("SELECT * FROM tedi_call_costs ORDER BY id")).toEqual(
			costsBefore,
		);
	});
});

describe("retention step runner", () => {
	it("runs all catalog lifecycle writes when the unhealthy-app count rejects", async () => {
		const env = coreEnv(await migratedCoreDatabase());
		vi.mocked(getStaleUnhealthyAppCount).mockRejectedValueOnce(
			new Error("Failed query: select private_table"),
		);

		await withCoreStore(env, () =>
			catalogRetentionSteps(stepContext(env))
				.driftAndLifecycle.find(({ id }) => id === "catalog-lifecycle")!
				.run({ deadlineMs: Date.now() + 1_000 }),
		);

		expect(autoHideUnhealthyCatalogApps).toHaveBeenCalledOnce();
		expect(autoDisableDeadMcpCatalogApps).toHaveBeenCalledOnce();
		expect(autoDelistStaleCatalogAppsWithStats).toHaveBeenCalledOnce();
		expect(console.warn).toHaveBeenCalledWith({
			event: "retention_cleanup.unhealthy_app_count_failed",
			exception: { type: "Error" },
		});
	});

	// No store: this classifies D1's own error text.
	it("classifies a failed D1 step without logging SQL or stopping later steps", async () => {
		const result = await runRetentionSteps(
			[
				{
					id: "platform-cron-abandoned",
					run: async () => {
						throw new Error("Failed query: select private_table token=secret", {
							cause: new Error("D1_ERROR: operation failed", {
								cause: new Error("D1 DB is overloaded [code: 7429] secret"),
							}),
						});
					},
				},
				{ id: "next", run: async () => ({ nextDeleted: 1 }) },
			],
			{ deadlineMs: Date.now() + 100, minStepMs: 0, pauseMs: 0 },
		);
		expect(result.counts).toMatchObject({
			stepsFailed: 1,
			stepsCompleted: 1,
			nextDeleted: 1,
		});
		const entry = JSON.parse(
			vi.mocked(console.error).mock.calls[0]![0] as string,
		);
		expect(entry).toMatchObject({
			event: "retention_cleanup.step_failed",
			step: "platform-cron-abandoned",
			causeChain: [
				{ messageClass: ["D1_ERROR"] },
				{ messageClass: ["overloaded"], numericCode: "7429" },
			],
		});
		expect(JSON.stringify(entry)).not.toMatch(/private_table|secret|select/);
	});
});

describe("work-graph steward organization paging", () => {
	const orgIds = Array.from(
		{ length: 150 },
		(_, index) => `org-${String(index).padStart(3, "0")}`,
	);
	const runSteward = async (cursor: string | null) => {
		vi.mocked(listOrgIdsWithOpenWorkItems).mockImplementation(
			async (_db, params) =>
				orgIds
					.filter((id) => !params?.afterOrgId || id > params.afterOrgId)
					.slice(0, params?.limit ?? 100),
		);
		vi.mocked(getPlatformCronCheckpoint).mockImplementation(async (_db, id) =>
			id === "work-graph-steward:after-org" ? cursor : null,
		);
		vi.mocked(settleLapsedChecks).mockClear();
		await runMaintenance(await migratedCoreDatabase());
		return vi.mocked(settleLapsedChecks).mock.calls.map((call) => call[1]);
	};

	it("visits every organization, including those sorting after the 100th", async () => {
		expect(await runSteward(null)).toEqual(orgIds);
	});

	it("resumes after the saved organization and wraps around to the start", async () => {
		expect(await runSteward("org-099")).toEqual([
			...orgIds.slice(100),
			...orgIds.slice(0, 99),
		]);
	});
});
