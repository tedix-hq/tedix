import { DatabaseSync } from "node:sqlite";
import { coreDb } from "@tedix/db/core-store/scope";
import { tediCallCosts } from "@tedix/db/schema/tedi-usage";
import { appCatalogHealthHistory } from "@tedix/db/schema/catalog-sync";
import { kernelToolResults } from "@tedix/db/schema/kernel-tool-results";
import { organizations } from "@tedix/db/schema/organizations";
import { apiKeyUsageReceipts } from "@tedix/db/schema/api-keys";
import { osGadgetStateMutations } from "@tedix/db/schema/os-gadget-state";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	autoDelistStaleCatalogAppsWithStats,
	autoDisableDeadMcpCatalogApps,
	autoHideUnhealthyCatalogApps,
	getStaleUnhealthyAppCount,
} from "@tedix/db/queries/catalog/scheduled-maintenance";
import { getPlatformCronCheckpoint } from "@tedix/db/queries/platform-cron-executions";
import { listOrgIdsWithOpenWorkItems } from "@tedix/db/queries/work-graph-steward";
import { settleLapsedChecks } from "@tedix/db/queries/work-items/lapsed-check-settlement";
import {
	runRetentionMaintenance,
	runRetentionSteps,
} from "./retention-maintenance";
import { catalogRetentionSteps } from "./retention-steps-catalog";
import { runtimeRetentionSteps } from "./retention-steps-runtime";

// Keep real D1 cost storage and one operational expiry as the behavioral control.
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
vi.mock("@tedix/db/queries/platform-cron-executions", () => ({
	terminalizeAbandonedPlatformCronExecutions: vi.fn().mockResolvedValue(2),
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
		.mockResolvedValue({ removedIds: ["old-copy"] }),
}));
vi.mock("@tedix/db/queries/fact-lifecycle", () => ({
	FACT_TTL_SWEEP_HOMEOSTAT_MAX_BATCHES_PER_ORG: 10,
	sweepExpiredProbationFacts: vi.fn().mockResolvedValue({ archivedIds: [] }),
}));
vi.mock("@tedix/db/queries/flywheel/cron-darkness", () => ({
	findDarkCognitiveCrons: vi.fn().mockResolvedValue([]),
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
afterEach(() => vi.restoreAllMocks());

const emptyBucket = () => ({
	list: vi.fn().mockResolvedValue({ objects: [], truncated: false }),
	delete: vi.fn(),
});

describe("nightly kernel tool result cleanup", () => {
	it.each([
		{ name: "drains all three batches", deadlineReached: false, deleted: 120 },
		{ name: "stops at the deadline", deadlineReached: true, deleted: 50 },
	])("$name", async ({ deadlineReached, deleted }) => {
		const sqlite = new DatabaseSync(":memory:");
		try {
			sqlite.exec("PRAGMA foreign_keys = OFF;");
			sqlite.exec(schemaDdl(organizations, kernelToolResults));
			const insert = sqlite.prepare(
				`INSERT INTO kernel_tool_results
				(id, organization_id, conversation_id, source_kind, source_id, object_key,
				 sha256, byte_size, created_at, expires_at)
				VALUES (?, 'org', 'conversation', 'direct_read', ?, ?, 'digest', 1,
				        '2026-09-19T00:00:00.000Z', ?)`,
			);
			for (let index = 0; index < 120; index++) {
				const id = `expired-${index}`;
				insert.run(id, id, id, "2026-09-20T00:00:00.000Z");
			}
			insert.run("fresh", "fresh", "fresh", "2026-09-22T00:00:00.000Z");

			const scheduledDate = new Date("2026-09-21T03:00:00Z");
			const deadlineMs = scheduledDate.getTime() + 60_000;
			const clock = vi
				.spyOn(Date, "now")
				.mockReturnValue(scheduledDate.getTime());
			let objectsDeleted = 0;
			const deleteObject = vi.fn(async () => {
				objectsDeleted++;
				if (deadlineReached && objectsDeleted === 50)
					clock.mockReturnValue(deadlineMs);
			});
			const env = {
				DB: createD1Facade(sqlite),
				TEDI_R2_BUCKET: { delete: deleteObject },
			} as unknown as CloudflareEnv;
			const { receiptsAndResults } = runtimeRetentionSteps({
				env,
				event: {
					scheduledTime: scheduledDate.getTime(),
				} as ScheduledController,
				runId: "retention-test",
				db: coreDb(env),
				scheduledDate,
			});
			const step = receiptsAndResults.find(
				({ id }) => id === "kernel-tool-results",
			)!;

			expect(await step.run({ deadlineMs })).toEqual({
				kernelToolResultsDeleted: deleted,
			});
			expect(deleteObject).toHaveBeenCalledTimes(deleted);
			expect(
				sqlite
					.prepare("SELECT count(*) AS remaining FROM kernel_tool_results")
					.get(),
			).toEqual({ remaining: 121 - deleted });
			expect(
				sqlite
					.prepare("SELECT id FROM kernel_tool_results WHERE id = 'fresh'")
					.get(),
			).toEqual({ id: "fresh" });
		} finally {
			sqlite.close();
		}
	});
});

describe("scheduled usage evidence retention", () => {
	it("retains aged unpriced, failed and priced calls while expiring operational health history", async () => {
		const sqlite = new DatabaseSync(":memory:");
		try {
			sqlite.exec("PRAGMA foreign_keys = OFF;");
			sqlite.exec(
				schemaDdl(
					organizations,
					kernelToolResults,
					tediCallCosts,
					appCatalogHealthHistory,
					apiKeyUsageReceipts,
					osGadgetStateMutations,
				),
			);
			sqlite.exec(`INSERT INTO api_key_usage_receipts VALUES
				('aged-receipt', 'batch', '2026-08-01T00:00:00.000Z'),
				('recent-receipt', 'batch', '2026-09-20T00:00:00.000Z')`);
			sqlite.exec(`INSERT INTO os_gadget_state_mutations
				(organization_id, gadget_id, idempotency_key, digest, status, created_at) VALUES
				('org', 'gadget', 'old-applied', 'a', 'applied', '2026-08-22T02:59:59.999Z'),
				('org', 'gadget', 'old-conflict', 'b', 'conflict', '2026-08-01T00:00:00.000Z'),
				('org', 'gadget', 'old-pending', 'c', 'pending', '2026-08-01T00:00:00.000Z'),
				('org', 'gadget', 'at-cutoff', 'd', 'applied', '2026-08-22T03:00:00.000Z')`);
			const old = new Date(Date.now() - 60 * 86_400_000).toISOString();
			const recent = new Date().toISOString();
			for (const quality of [
				"ok",
				"quarantined_no_pricing",
				"quarantined_failed",
			]) {
				for (const [age, timestamp] of [
					["old", old],
					["recent", recent],
				]) {
					const id = `${quality}-${age}`;
					sqlite
						.prepare(
							`INSERT INTO tedi_call_costs (id, gateway_log_id, gateway_id, snapshot_at, created_at, model, provider, input_tokens, output_tokens, total_tokens, estimated_cost_usd, success, data_quality) VALUES (?, ?, 'gateway', ?, ?, 'unresolved-model', 'azure-openai', 100, 20, 120, ?, ?, ?)`,
						)
						.run(
							id,
							id,
							timestamp,
							timestamp,
							quality === "ok" ? 0.5 : 0,
							quality === "quarantined_failed" ? 0 : 1,
							quality,
						);
				}
			}
			for (const [id, timestamp] of [
				["old", old],
				["recent", recent],
			]) {
				sqlite
					.prepare(
						"INSERT INTO app_catalog_health_history (id, catalog_app_id, checked_at, status) VALUES (?, 'app', ?, 'healthy')",
					)
					.run(id, timestamp);
			}
			const before = sqlite
				.prepare("SELECT * FROM tedi_call_costs ORDER BY id")
				.all();
			vi.spyOn(console, "warn").mockImplementation(() => {});
			vi.spyOn(console, "error").mockImplementation(() => {});
			vi.spyOn(console, "log").mockImplementation(() => {});
			const env = {
				DB: createD1Facade(sqlite),
				R2_BUCKET: emptyBucket(),
				CATALOG_INTEGRITY_WORKFLOW: {
					create: vi.fn().mockResolvedValue({ id: "integrity" }),
				},
			} as unknown as CloudflareEnv;
			const result = await runRetentionMaintenance(
				env,
				{
					scheduledTime: Date.parse("2026-09-21T03:00:00Z"),
				} as ScheduledController,
				"retention-test",
				0,
			);
			expect(
				sqlite
					.prepare("SELECT id FROM app_catalog_health_history ORDER BY id")
					.all(),
			).toEqual([{ id: "recent" }]);
			expect(result.healthHistoryDeleted).toBe(1);
			expect(result.apiKeyUsageReceiptsDeleted).toBe(1);
			expect(result.gadgetStateMutationReceiptsDeleted).toBe(2);
			expect(
				sqlite
					.prepare(
						"SELECT idempotency_key FROM os_gadget_state_mutations ORDER BY idempotency_key",
					)
					.all(),
			).toEqual([
				{ idempotency_key: "at-cutoff" },
				{ idempotency_key: "old-pending" },
			]);
			expect(
				sqlite.prepare("SELECT id FROM api_key_usage_receipts").all(),
			).toEqual([{ id: "recent-receipt" }]);
			expect(
				sqlite.prepare("SELECT * FROM tedi_call_costs ORDER BY id").all(),
			).toEqual(before);
		} finally {
			sqlite.close();
		}
	});
});

describe("retention step runner", () => {
	it("runs all catalog lifecycle writes when the unhealthy-app count rejects", async () => {
		const sqlite = new DatabaseSync(":memory:");
		try {
			const env = { DB: createD1Facade(sqlite) } as CloudflareEnv;
			const db = coreDb(env);
			const scheduledDate = new Date("2026-09-21T03:00:00Z");
			const { driftAndLifecycle } = catalogRetentionSteps({
				env,
				event: {
					scheduledTime: scheduledDate.getTime(),
				} as ScheduledController,
				runId: "retention-test",
				db,
				scheduledDate,
			});
			const step = driftAndLifecycle.find(
				({ id }) => id === "catalog-lifecycle",
			)!;
			const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
			vi.mocked(getStaleUnhealthyAppCount).mockRejectedValueOnce(
				new Error("Failed query: select private_table"),
			);

			await step.run({ deadlineMs: Date.now() + 1_000 });

			expect(autoHideUnhealthyCatalogApps).toHaveBeenCalledWith(db, 30);
			expect(autoDisableDeadMcpCatalogApps).toHaveBeenCalledWith(
				db,
				expect.any(Object),
			);
			expect(autoDelistStaleCatalogAppsWithStats).toHaveBeenCalledWith(db, 21);
			expect(warning).toHaveBeenCalledWith({
				event: "retention_cleanup.unhealthy_app_count_failed",
				exception: { type: "Error" },
			});
		} finally {
			sqlite.close();
		}
	});

	it("classifies a failed D1 step without logging SQL or stopping later steps", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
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
		const entry = JSON.parse(logged.mock.calls[0]![0] as string);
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
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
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
		const sqlite = new DatabaseSync(":memory:");
		try {
			await runRetentionMaintenance(
				{
					DB: createD1Facade(sqlite),
					R2_BUCKET: emptyBucket(),
				} as unknown as CloudflareEnv,
				{
					scheduledTime: Date.parse("2026-09-21T03:00:00Z"),
				} as ScheduledController,
				"steward-paging-test",
				0,
			);
		} finally {
			sqlite.close();
		}
		return vi.mocked(settleLapsedChecks).mock.calls.map((call) => call[1]);
	};

	it("visits every organization, including those sorting after the 100th", async () => {
		const visited = await runSteward(null);
		expect(visited).toEqual(orgIds);
	});

	it("resumes after the saved organization and wraps around to the start", async () => {
		const visited = await runSteward("org-099");
		expect(visited).toEqual([...orgIds.slice(100), ...orgIds.slice(0, 99)]);
	});
});
