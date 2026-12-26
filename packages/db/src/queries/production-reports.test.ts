import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import type { AppMetadata } from "../schema/apps";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbQueryClient } from "../query-client";
import { createMigratedPostgres } from "../test/test-postgres";
import { readCutoverLossReport } from "./cutover-loss-report";
import { readLegacyAppMetadataReport } from "./legacy-app-billing-reports";
import { readLegacySkillRunFallbacksReport } from "./legacy-skill-display-reports";
import {
	appCatalog,
	apps,
	organizations,
	runtimeSubmissions,
	skillEntries,
	skillRuns,
	tediApprovalRequests,
	tediCronExecutions,
	tedis,
} from "../schema-pg/core";

// A wrong zero here would clear a read path for deletion while stored rows
// still need it.
describe("legacy production reports", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;

	beforeAll(async () => {
		({ db, close } = await createMigratedPostgres());
		await db
			.insert(organizations)
			.values({ id: "org-1", name: "Org 1", slug: "org-1" });
	}, 120_000);

	afterAll(async () => {
		await close?.();
	});

	it("counts legacy app metadata", async () => {
		await db.insert(appCatalog).values({
			id: "catalog-1",
			name: "Catalog",
			connectorType: "MCP",
			lastSyncedAt: "2026-01-01T00:00:00Z",
		});
		const app = (slug: string, metadata: unknown, extra = {}) => ({
			id: `app-${slug}`,
			organizationId: "org-1",
			name: slug,
			slug,
			metadata: metadata as AppMetadata,
			...extra,
		});
		await db.insert(apps).values([
			app("current", {
				mcpConfig: {
					autoSync: true,
					aggregateApps: [{ slug: "a", appId: "app-a", connectionLabel: "L" }],
				},
			}),
			app("slug-only", {
				mcpConfig: { inactiveAggregateApps: [{ slug: "b" }] },
			}),
			app("base", { mcpConfig: {} }, { catalogAppId: "catalog-1" }),
			app(
				"base-current",
				{ mcpConfig: { autoSync: false } },
				{ catalogAppId: "catalog-1" },
			),
			app("openapi", {
				mcpConfig: { openApiSync: { specUrl: "x" }, connectionLabel: "L" },
			}),
			app("site", { mcpConfig: { connectionLabel: "L" } }),
			app("empty", null),
		]);
		expect(
			await readLegacyAppMetadataReport(db as unknown as DbQueryClient),
		).toEqual({
			apps: 7,
			aggregateEntriesWithoutAppId: 1,
			catalogBaseAppsWithoutAutoSync: 1,
			openApiAppsWithConnectionLabel: 1,
			appsWithConnectionLabel: 2,
			appsWithLabelledAggregateEntries: 1,
		});
	});

	it("counts skill run fallbacks and distinguishes open from historical records", async () => {
		const now = new Date("2026-12-15T12:00:00.000Z");
		const tediId = "11111111-1111-4111-8111-111111111111";
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: tediId,
			organizationId: "org-1",
			name: "Tedi",
			slug: "tedi",
		});
		const skill = (id: string, workflow: string | null) => ({
			id,
			organizationId: "org-1",
			tediId,
			title: id,
			folderPath: id,
			description: id,
			content: id,
			files: workflow === null ? null : { "scripts/workflow.ts": workflow },
		});
		await db
			.insert(skillEntries)
			.values([
				skill("skill-current", "export default {};"),
				skill("skill-empty", null),
			]);
		const run = (id: string, skillId: string, startedAt: string) => ({
			id,
			organizationId: "org-1",
			skillId,
			tediId,
			workflowInstanceId: `wf-${id}`,
			runtimeEnvironment: "production" as const,
			startedAt,
			skillRevision: 1,
		});
		await db
			.insert(skillRuns)
			.values([run("run-latest", "skill-current", "2026-12-02T00:00:00Z")]);
		const submission = (
			id: string,
			status: "admitted" | "running" | "reserved" | "settled",
			extra: Partial<typeof runtimeSubmissions.$inferInsert> = {},
		) => ({
			id,
			organizationId: "org-1",
			subjectKind: "tedi" as const,
			subjectId: tediId,
			tediId,
			sourceKind: "skill_workflow" as const,
			status,
			phase: "admitted" as const,
			metadata: { workflowExecutionEpoch: 0 },
			...extra,
		});
		await db.insert(runtimeSubmissions).values([
			submission("sub-settled", "settled", { metadata: null }),
			submission("sub-open-no-epoch", "admitted", { metadata: null }),
			submission("sub-open-other-meta", "reserved", {
				metadata: { workflowRestartId: "r" },
			}),
			submission("sub-chat-no-epoch", "running", {
				sourceKind: "tedi_message",
				metadata: null,
			}),
		]);
		const approval = (
			id: string,
			status: "pending" | "approved" | "rejected",
			actionType: string,
			payload: Record<string, JsonValue>,
		) => ({
			id,
			tediId,
			orgId: "org-1",
			actionType,
			description: id,
			payload,
			status,
			createdAt: "2026-12-01T00:00:00Z",
			expiresAt: "2027-01-01T00:00:00Z",
		});
		await db.insert(tediApprovalRequests).values([
			approval("ap-legacy", "pending", "mcp.tool_call", {
				target: { configHash: "c" },
			}),
			approval("ap-legacy-consumed", "approved", "mcp.tool_call", {
				target: { configHash: "c" },
				consumedAt: "2026-12-02T00:00:00Z",
			}),
			approval("ap-legacy-rejected", "rejected", "mcp.tool_call", {
				target: { configHash: "c" },
			}),
			approval("ap-current", "approved", "mcp.tool_call", {
				target: { configHash: "c", dispatchHash: "d" },
			}),
			approval("ap-no-target", "pending", "mcp.tool_call", {}),
			approval("ap-repo-null", "pending", "kernel.write", {
				kind: "repo_commit_write",
				changeFingerprint: null,
			}),
			approval("ap-repo-current", "approved", "kernel.write", {
				kind: "repo_commit_write",
				changeFingerprint: "a".repeat(64),
			}),
			approval("ap-repo-rejected", "rejected", "kernel.write", {
				kind: "repo_commit_write",
			}),
		]);
		const cron = (id: string, startedAt: string) => ({
			id,
			tediId,
			orgId: "org-1",
			cronName: "reflect",
			fireKey: id,
			status: "success" as const,
			startedAt,
		});
		await db
			.insert(tediCronExecutions)
			.values([
				cron("cron-old", "2026-12-01T00:00:00.000Z"),
				cron("cron-recent", "2026-12-15T06:00:00.000Z"),
			]);

		expect(
			await readLegacySkillRunFallbacksReport(
				db as unknown as DbQueryClient,
				now,
			),
		).toEqual({
			openWorkflowSubmissionsWithoutEpoch: 2,
			ownerToolApprovalsWithoutDispatchHash: 1,
			repoCommitApprovalsWithoutFingerprint: 1,
			cronLedgerRows: 2,
			cronLedgerRowsLast24h: 1,
		});
	});

	// A false "nothing lost" or "nothing stopped" would close the accounting.
	it("lists a schedule that has not run since the database move", async () => {
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: "tedi-move",
			organizationId: "org-1",
			name: "Mover",
			slug: "mover",
		});
		const fire = (id: string, cronName: string, startedAt: string) => ({
			id,
			tediId: "tedi-move",
			orgId: "org-1",
			cronName,
			fireKey: id,
			startedAt,
		});
		await db
			.insert(tediCronExecutions)
			.values([
				fire("s1", "stopped", "2026-11-05T12:00:00Z"),
				fire("s2", "stopped", "2026-11-06 12:00:00"),
				fire("r1", "running", "2026-11-05T12:00:00Z"),
				fire("r2", "running", "2026-11-06 12:00:00"),
				fire("r3", "running", "2026-11-19T12:00:00Z"),
			]);
		const rows = await readCutoverLossReport(db, {
			now: new Date("2026-11-20T00:00:00Z"),
			deadline: Date.now() + 60_000,
		});
		expect(rows.filter((row) => row.check === "tedi_schedule")).toMatchObject([
			{ cron: "stopped", stopped: "no run since the move" },
		]);
	});
});
