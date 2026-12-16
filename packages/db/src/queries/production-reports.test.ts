import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { apps } from "../schema/apps";
import { tediApprovalRequests } from "../schema/approvals";
import { appCatalog, appCatalogSyncLogs } from "../schema/catalog";
import { skillEntries, skillRuns } from "../schema/cognitive";
import { tediCronExecutions } from "../schema/cron-executions";
import { harnessVersions } from "../schema/harness-versions";
import { organizations } from "../schema/organizations";
import { platformCronCheckpoints } from "../schema/platform-cron-executions";
import { runtimeSubmissions } from "../schema/runtime-submissions";
import { tedis } from "../schema/tedis";
import type { AppMetadata } from "../schema/apps";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbQueryClient } from "../query-client";
import { createMigratedStore } from "../test/migrated-stores";
import { readLegacyAppMetadataReport } from "./legacy-app-billing-reports";
import { readLegacySkillRunFallbacksReport } from "./legacy-skill-display-reports";

// A wrong zero here would clear a read path for deletion while stored rows
// still need it, so each count is checked on both stores.
describe.each(["d1", "postgres"] as const)(
	"legacy app metadata report (%s)",
	(store) => {
		let db: DbClient;
		let close: () => void | Promise<void>;

		beforeAll(async () => {
			({ db, close } = await createMigratedStore(store));
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org-1", name: "Org 1", slug: "org-1" });
			await db.insert(coreTable(db, appCatalog)).values({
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
			await db.insert(coreTable(db, apps)).values([
				app("current", {
					mcpConfig: {
						autoSync: true,
						aggregateApps: [{ slug: "a", appId: "app-a" }],
					},
				}),
				app("string", JSON.stringify({ mcpConfig: {} })),
				app("scope-sync", {
					mcpConfig: { scopeSync: { syncMethod: "POST" } },
				}),
				app("blog", { blogConfig: { language: "de" } }),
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
			const log = (id: string, source: string | null, details: unknown) => ({
				id,
				syncType: "full",
				source: source as never,
				startedAt: "2026-01-01T00:00:00Z",
				details: details as Record<string, never>,
			});
			await db.insert(coreTable(db, appCatalogSyncLogs)).values([
				log("log-legacy", null, { filesProcessed: ["smithery-live"] }),
				log("log-labelled", null, {
					source: "smithery",
					filesProcessed: ["smithery-live"],
				}),
				log("log-source", "smithery", { filesProcessed: ["x-live"] }),
				log("log-plain", null, { filesProcessed: ["smithery.json"] }),
			]);
		}, 120_000);

		afterAll(async () => {
			await close?.();
		});

		it("counts each legacy shape once", async () => {
			expect(
				await readLegacyAppMetadataReport(db as unknown as DbQueryClient),
			).toEqual({
				apps: 10,
				metadataNotJson: 0,
				metadataJsonString: 1,
				scopeSyncLegacyKeys: 1,
				blogConfigLanguage: 1,
				aggregateEntriesWithoutAppId: 1,
				catalogBaseAppsWithoutAutoSync: 1,
				openApiAppsWithConnectionLabel: 1,
				appsWithConnectionLabel: 2,
				syncLogsWithLiveFileMarker: 1,
			});
		});
	},
);

// Each zero here clears a fallback for deletion, so each count is checked on
// both stores against rows that must and must not be counted.
describe.each(["d1", "postgres"] as const)(
	"legacy skill run fallbacks report (%s)",
	(store) => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		const now = new Date("2026-12-15T12:00:00.000Z");
		const tediId = "11111111-1111-4111-8111-111111111111";

		beforeAll(async () => {
			({ db, close } = await createMigratedStore(store));
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org-1", name: "Org 1", slug: "org-1" });
			await db.insert(coreTable(db, tedis)).values({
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
				.insert(coreTable(db, skillEntries))
				.values([
					skill(
						"skill-guard",
						'return { summary: "Outside the local slot window; no reads or writes." };',
					),
					skill("skill-current", "export default {};"),
					skill("skill-empty", null),
				]);
			const run = (
				id: string,
				skillId: string,
				startedAt: string,
				extra: Pick<
					Partial<typeof skillRuns.$inferInsert>,
					"error" | "workflowRetiredAt" | "skillRevision"
				> = {},
			) => ({
				id,
				organizationId: "org-1",
				skillId,
				tediId,
				workflowInstanceId: `wf-${id}`,
				runtimeEnvironment: "production" as const,
				startedAt,
				skillRevision: 1,
				...extra,
			});
			await db.insert(coreTable(db, skillRuns)).values([
				run("run-revoked", "skill-current", "2026-12-01T00:00:00Z", {
					error: "REVOKED: owner",
				}),
				run("run-revoked-retired", "skill-current", "2026-12-01T00:01:00Z", {
					error: "REVOKED",
					workflowRetiredAt: "2026-12-01T00:02:00Z",
				}),
				run("run-revoked-lookalike", "skill-current", "2026-12-01T00:03:00Z", {
					error: "REVOKEDX",
				}),
				run("run-old-null", "skill-current", "2026-12-01T00:04:00Z", {
					skillRevision: null,
				}),
				run("run-latest", "skill-current", "2026-12-02T00:00:00Z"),
				run("run-latest-null", "skill-guard", "2026-12-03T00:00:00Z", {
					skillRevision: null,
				}),
			]);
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
			await db.insert(coreTable(db, runtimeSubmissions)).values([
				submission("sub-open-null-phase", "running", { phase: null }),
				submission("sub-done-null-phase", "settled", { phase: null }),
				submission("sub-open-no-epoch", "admitted", { metadata: null }),
				submission("sub-open-other-meta", "reserved", {
					metadata: { workflowRestartId: "r" },
				}),
				submission("sub-done-no-epoch", "settled", { metadata: null }),
				submission("sub-chat-no-epoch", "running", {
					sourceKind: "tedi_message",
					metadata: null,
				}),
				submission("sub-current", "running"),
			]);
			const harness = (id: string, orgId: string | null) => ({
				id,
				tediId,
				orgId,
				version: id,
				components: {},
				createdAt: "2026-12-01T00:00:00Z",
			});
			await db
				.insert(coreTable(db, harnessVersions))
				.values([harness("hv-null", null), harness("hv-org", "org-1")]);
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
			await db.insert(coreTable(db, tediApprovalRequests)).values([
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
			await db.insert(coreTable(db, platformCronCheckpoints)).values({
				scheduleId: "commitment-wakes",
				through: "2026-12-15T00:00:00Z",
			});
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
				.insert(coreTable(db, tediCronExecutions))
				.values([
					cron("cron-old", "2026-12-01T00:00:00.000Z"),
					cron("cron-recent", "2026-12-15T06:00:00.000Z"),
				]);
		}, 120_000);

		afterAll(async () => {
			await close?.();
		});

		it("counts each fallback shape once", async () => {
			expect(
				await readLegacySkillRunFallbacksReport(
					db as unknown as DbQueryClient,
					now,
				),
			).toEqual({
				factoryWorkflowsWithSlotGuard: 1,
				revokedRunsWithoutRetirement: 1,
				runsWithoutRevision: 2,
				latestRunsWithoutRevision: 1,
				submissionsWithoutPhase: 2,
				openSubmissionsWithoutPhase: 1,
				openWorkflowSubmissionsWithoutEpoch: 2,
				harnessVersionsWithoutOrg: 1,
				ownerToolApprovalsWithoutDispatchHash: 1,
				repoCommitApprovalsWithoutFingerprint: 1,
				commitmentWakeCheckpointRows: 1,
				cronLedgerRows: 2,
				cronLedgerRowsLast24h: 1,
			});
		});
	},
);
