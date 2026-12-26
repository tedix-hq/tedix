import * as preflight from "@tedix/db/queries/legacy-cleanup-preflight-reports";
import * as graph from "../../integrations/graph-db/client";
import {
	organizations,
	workAttempts,
	workItems,
	workInteractionResponses,
	workInteractions,
} from "@tedix/db/schema-pg/core";
import { createRouterClient } from "@orpc/server";
import type { ProductionReportId } from "@tedix/api-contract/schemas/production-reports";
import { eq } from "drizzle-orm";
import { listWorkItemCommentPage } from "@tedix/db/queries/work-items/comments";
import * as targets from "@tedix/db/queries/retention-backlog-report";
import {
	readInlineLeases,
	swapLeaseBodies,
	type InlineLease,
} from "@tedix/db/queries/workstation-lease-migration";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import type { PostgresTestEngine } from "@tedix/db/test/test-postgres";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { PRODUCTION_REPORTS } from "../../services/production-reports-catalog";
import { runProductionReport } from "../../services/production-reports";
import {
	runStoreInspection,
	runWorkspaceStoreLegacyShapes,
} from "../../services/production-reports-cloudflare";
import type { BaseContext } from "../orpc";
import { productionReportsContractRouter } from "./production-reports";
import * as admin from "./tedis/runtime-admin";

const runner = vi.hoisted(() => ({
	agent:
		vi.fn<
			typeof import("./work-items-external-agent-session").verifiedExternalAgent
		>(),
}));
vi.mock("./work-items-external-agent-session", async (original) => {
	const actual =
		await original<typeof import("./work-items-external-agent-session")>();
	return { ...actual, verifiedExternalAgent: runner.agent };
});

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_ORG_ID = "00000000-0000-4000-8000-000000000002";
const WORK_ID = "33333333-3333-4333-8333-333333333331";
const OTHER_WORK_ID = "33333333-3333-4333-8333-333333333332";
const ATTEMPT_ID = "44444444-4444-4444-8444-444444444441";
const operatorEnv = {
	PRODUCTION_REPORT_OPERATOR_ORGS: `${OTHER_ORG_ID}, ${ORG_ID}`,
};
const reportInput = (reportId: ProductionReportId) => ({
	reportId,
	workItemId: WORK_ID,
	attemptId: ATTEMPT_ID,
});

const agent = {
	executor: {
		type: "external_agent" as const,
		id: "runner",
		sessionId: "runner-session",
	},
	externalSessionKey: "opencode:runner-host",
	harness: "opencode",
	modelId: null,
	modelVersion: null,
	clientRecordId: "client-record",
	creditEligible: false,
	ownerBound: false,
} as unknown as NonNullable<Awaited<ReturnType<typeof runner.agent>>>;

/** Seed an Attempt without admission; the reports only read it. */
async function unchecked<T>(
	engine: PostgresTestEngine,
	write: () => PromiseLike<T>,
) {
	await engine.exec("SET session_replication_role = replica");
	try {
		return await write();
	} finally {
		await engine.exec("SET session_replication_role = origin");
	}
}

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	const now = new Date().toISOString();
	await db.insert(organizations).values({
		id: ORG_ID,
		name: "Report test organization",
		slug: "report-test",
		descopeTenantId: "tenant-report-test",
	});
	for (const id of [WORK_ID, OTHER_WORK_ID])
		await db.insert(workItems).values({
			admissionSpecRevision: "test",
			id,
			orgId: ORG_ID,
			title: id,
			createdAt: now,
		});
	await unchecked(engine, () =>
		db.insert(workAttempts).values({
			id: ATTEMPT_ID,
			orgId: ORG_ID,
			workItemId: WORK_ID,
			executorType: "external_agent",
			executorId: "runner",
			executorSessionId: "runner-session",
			externalSessionKey: "opencode:runner-host",
			admissionId: "admission-1",
			runtimeState: "running",
			attemptNumber: 1,
			startedAt: now,
			heartbeatAt: now,
			expiresAt: new Date(Date.now() + 600_000).toISOString(),
		}),
	);
	runner.agent.mockResolvedValue(agent);
	const clientFor = (env: Record<string, string> = {}, orgId = ORG_ID) =>
		createRouterClient(productionReportsContractRouter, {
			context: {
				db,
				env: { ENVIRONMENT: "test", ...env },
				url: new URL("https://api.tedix.test/rpc/productionReports"),
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": orgId,
					"X-Tedix-Tedi-Id": "55555555-5555-4555-8555-555555555555",
					"X-Tedix-Tedi-Scopes": "mcp:work.read mcp:work.write",
				}),
			} as unknown as BaseContext,
		});
	return { clientFor, db, engine };
}

describe("production reports", () => {
	afterEach(() => vi.restoreAllMocks());

	it("refuses incomplete graph counts and keeps comparison keys out of the report", async () => {
		const organizations = Array.from({ length: 14 }, (_, i) => ({
			organizationId: "org-" + i,
			facts: ["private-key"],
			decisions: [],
			links: [],
		}));
		vi.spyOn(preflight, "readUnrepairedMemoryKeys").mockResolvedValue(
			organizations,
		);
		const rows = organizations.map(({ organizationId }) => ({
			organizationId,
			facts: 0,
			decisions: 0,
			links: 1,
		}));
		vi.spyOn(graph, "runCypherWithParams")
			.mockResolvedValueOnce(rows.slice(1))
			.mockResolvedValueOnce(
				rows.map((row) => ({ ...row, extra: "private-key" })),
			);
		const run = () =>
			runProductionReport("graph_only_memory", {
				context: { env: {} } as BaseContext,
				organizationId: ORG_ID,
				now: new Date(),
			});
		await expect(run()).rejects.toThrow("Incomplete graph comparison");
		expect((await run()).rows).toEqual(rows);
	});

	it("runs a catalog report for the runner's admitted Attempt and posts its receipt", async () => {
		const { clientFor, db } = await fixture();
		const result = await clientFor().run(
			reportInput("agent_scorecard_query_plan"),
		);
		expect(result).toMatchObject({ store: "postgres", complete: true });
		expect(result.rows.length).toBeGreaterThan(0);
		expect(
			result.rows.every((row) => Array.isArray(row.plan) && row.plan.length),
		).toBe(true);
		const [receipt] = (
			await listWorkItemCommentPage(db, {
				orgId: ORG_ID,
				workItemId: WORK_ID,
				limit: 10,
			})
		).comments;
		expect(receipt).toMatchObject({
			id: result.receipt.commentId,
			authorType: "external_agent",
			authorId: "runner",
			metadata: {
				kind: "production_report_receipt",
				reportId: "agent_scorecard_query_plan",
				attemptId: ATTEMPT_ID,
			},
		});
	});

	it("refuses unlisted reports and Attempts outside the caller's Work or organization", async () => {
		const { clientFor, db } = await fixture();
		const client = clientFor();
		const input = reportInput("agent_scorecard_query_plan");
		await expect(
			client.run({
				...input,
				reportId: "unlisted_report" as ProductionReportId,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			client.run({ ...input, workItemId: OTHER_WORK_ID }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(clientFor({}, OTHER_ORG_ID).run(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		runner.agent.mockResolvedValue(null);
		await expect(client.run(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(
			(
				await listWorkItemCommentPage(db, {
					orgId: ORG_ID,
					workItemId: WORK_ID,
					limit: 10,
				})
			).comments,
		).toEqual([]);
	});

	it("runs platform reports only for the configured operator organization", async () => {
		const { clientFor } = await fixture();
		const refused = clientFor({
			PRODUCTION_REPORT_OPERATOR_ORGS: OTHER_ORG_ID,
		});
		const input = reportInput("retention_backlog");
		await expect(refused.run(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const { reports } = await refused.list({});
		expect(
			reports.find((report) => report.id === "retention_backlog"),
		).toMatchObject({ available: false });

		await expect(clientFor(operatorEnv).run(input)).resolves.toMatchObject({
			complete: true,
			rows: expect.arrayContaining([
				expect.objectContaining({ table: "audit_events", eligibleRows: 0 }),
			]),
		});
	});

	it("writes only for the granted executor after a person explicitly approves", async () => {
		const { clientFor, db, engine } = await fixture();
		const approvalRequestId = "66666666-6666-4666-8666-666666666666";
		const grant = (executorId: string) => ({
			...operatorEnv,
			PRODUCTION_WRITE_REPORT_GRANTS: JSON.stringify({
				session_entries_upgrade: { approvalRequestId, executorId },
			}),
		});
		const targetsRead = vi
			.spyOn(targets, "listTediRuntimeTargetsPage")
			.mockResolvedValue([]);
		const input = reportInput("session_entries_upgrade");
		const refused = async (env: Record<string, string>) =>
			expect(clientFor(env).run(input)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		await refused(operatorEnv);
		await refused(grant("another-runner"));
		await refused(grant("runner"));
		const at = new Date().toISOString();
		await unchecked(engine, () =>
			db.insert(workInteractions).values({
				id: approvalRequestId,
				orgId: ORG_ID,
				kind: "question",
				status: "resolved",
				resolutionFence: "fence",
				subject: "Upgrade",
				prompt: "Upgrade the stores?",
				creatorType: "system",
				creatorId: "system",
				createdAt: at,
			}),
		);
		await refused(grant("runner"));
		await unchecked(engine, () =>
			db.insert(workInteractionResponses).values({
				id: "response",
				orgId: ORG_ID,
				interactionId: approvalRequestId,
				resolvedRequestVersion: 1,
				resolutionFence: "fence",
				responderType: "user",
				responderId: "owner",
				body: "Do not proceed",
				responseKind: "answer",
				resolvesRequest: true,
				metadata: { decisionChoice: "reject" },
				respondedAt: at,
			}),
		);
		await refused(grant("runner"));
		const setAnswer = (body: string, metadata: { decisionChoice?: string }) =>
			unchecked(engine, () =>
				db
					.update(workInteractionResponses)
					.set({ body, metadata })
					.where(eq(workInteractionResponses.id, "response")),
			);
		await setAnswer("Proceed", {});
		await refused(grant("runner"));
		await setAnswer("Proceed", { decisionChoice: "approve" });
		await refused(grant("another-runner"));
		expect(targetsRead).not.toHaveBeenCalled();
		await expect(clientFor(grant("runner")).run(input)).resolves.toMatchObject({
			complete: true,
		});
		expect(targetsRead).toHaveBeenCalledOnce();
	});

	it("counts shared-only calls by owner across batches and separates leases with no owner", async () => {
		const pg = await createPGliteFacade();
		try {
			await pg.engine.exec(`
				CREATE TABLE machine_tool_calls (id text PRIMARY KEY, org_id text NOT NULL, finished_at text);
				INSERT INTO machine_tool_calls SELECT i::text, 'first', NULL FROM generate_series(1,501) AS i;
				INSERT INTO machine_tool_calls VALUES ('502','second',NULL), ('503','second','2020-01-01T00:00:00.000Z');
				CREATE TABLE workstation_leases (org_id text, payload_revision text);
				INSERT INTO workstation_leases VALUES ('first',NULL), ('second','v1'), (NULL,NULL);
			`);
			const runtime = {
				async organizationMachineCallCoverage({
					orgId,
					ids,
				}: {
					orgId: string;
					ids: string[];
				}) {
					expect(ids.length).toBeLessThanOrEqual(500);
					return orgId === "first" ? ids.length : 0;
				},
			};
			const result = await runProductionReport("machine_history_preflight", {
				context: {
					db: pg.db,
					env: { WORKSPACE_RUNTIME: runtime },
				} as unknown as BaseContext,
				organizationId: ORG_ID,
				now: new Date(),
			});
			expect(result.rows).toEqual([
				{
					sharedCalls: 503,
					pastRetention: 1,
					sharedOnly: 1,
					inlineLeases: 2,
					withoutOrganization: 1,
				},
			]);
		} finally {
			await pg.close();
		}
	});

	it("pins both backups, rejects drift, publishes only unchanged leases and restores the original bodies", async () => {
		const pg = await createPGliteFacade();
		try {
			await pg.engine.exec(`
				CREATE TABLE workstation_leases(id text PRIMARY KEY, org_id text, payload_revision text,
					approval_ids jsonb, artifact_refs jsonb, capabilities jsonb, adapters jsonb, metadata jsonb);
				INSERT INTO workstation_leases SELECT id, 'owner', NULL, '["approval"]', '["artifact"]',
					'["shell"]', '[]', '{"childRunId":"run","nested":[1,2]}' FROM unnest(ARRAY['one','two']) AS id;
			`);
			const originals = await readInlineLeases(pg.db);
			const objects = new Map<string, string>();
			const bucket = {
				put: async (key: string, value: string) => objects.set(key, value),
				get: async (key: string) =>
					objects.has(key) ? new Response(objects.get(key)) : null,
			};
			const copy = vi.fn(async (_owner: string, rows: { leaseId: string }[]) =>
				rows.map((row) => ({ ...row, revision: `ref-${row.leaseId}` })),
			);
			const env = {
				TEDI_R2_BUCKET: bucket,
				PRODUCTION_WRITE_REPORT_GRANTS: "",
				WORKSPACE_RUNTIME: {
					leaseRevisionBackup: async () => [],
					copyInlineLeaseBodies: copy,
				},
			};
			const input = {
				context: { db: pg.db, env } as unknown as BaseContext,
				organizationId: ORG_ID,
				now: new Date(),
			};
			const backup = await runProductionReport("backup_inline_leases", input);
			const grant = {
				approvalRequestId: WORK_ID,
				executorId: "runner",
				leases: backup.rows[0],
			};
			env.PRODUCTION_WRITE_REPORT_GRANTS = JSON.stringify({
				migrate_inline_leases: grant,
			});
			await pg.engine.exec(
				`UPDATE workstation_leases SET metadata='{}' WHERE id='two'`,
			);
			await expect(
				runProductionReport("migrate_inline_leases", input),
			).rejects.toThrow("differs");
			expect(copy).not.toHaveBeenCalled();
			const reset = () =>
				pg.engine.exec(
					`UPDATE workstation_leases SET metadata='{"childRunId":"run","nested":[1,2]}' WHERE id='two'`,
				);
			await reset();
			copy.mockImplementationOnce(async (_owner, rows) => {
				await pg.engine.exec(
					`UPDATE workstation_leases SET metadata='{}' WHERE id='two'`,
				);
				return rows.map((row) => ({ ...row, revision: `ref-${row.leaseId}` }));
			});
			await expect(
				runProductionReport("migrate_inline_leases", input),
			).rejects.toThrow("changed");
			expect(await readInlineLeases(pg.db)).toHaveLength(2);
			await reset();
			const result = await runProductionReport("migrate_inline_leases", input);
			expect(result.rows[0]?.copied).toBe(2);
			expect(await readInlineLeases(pg.db)).toEqual([]);
			expect(
				(
					await pg.engine.query(
						"SELECT metadata,approval_ids FROM workstation_leases WHERE id='one'",
					)
				).rows,
			).toEqual([{ metadata: { childRunId: "run" }, approval_ids: [] }]);
			const receipt = result.rows[0]!.restore;
			const manifest = JSON.parse(
				objects.get(`private/inline-lease-backups/v1/${receipt}.json`)!,
			) as (InlineLease & { revision: string })[];
			await swapLeaseBodies(pg.db, manifest, "restore");
			expect(await readInlineLeases(pg.db)).toEqual(originals);
		} finally {
			await pg.close();
		}
	});

	function mockRuntimeReads(healthy: object, incomplete: object) {
		vi.spyOn(targets, "listTediRuntimeTargetsPage").mockResolvedValue([
			{ id: "one", slug: "one", isolateAgentId: null },
			{ id: "two", slug: "two", isolateAgentId: null },
		]);
		vi.spyOn(admin, "agentAdminFetch")
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: { ok: true, ...healthy },
			})
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: { ok: true, ...incomplete },
			});
	}

	it("does not certify an empty reminder inventory when a runtime reports a schedule error", async () => {
		const { clientFor } = await fixture();
		mockRuntimeReads(
			{ schedules: [] },
			{ schedules: [], error: "read failed" },
		);
		const result = await clientFor(operatorEnv).run(
			reportInput("legacy_guest_reminder_targets"),
		);
		expect(result).toMatchObject({
			complete: false,
			rows: [
				{ tedisInspected: 1, tedisUnavailable: 1, legacyHashedTargets: 0 },
			],
		});
	});

	it("counts a tedi runtime that omits a legacy-shape count as unavailable, not zero", async () => {
		const { clientFor } = await fixture();
		mockRuntimeReads(
			{
				guestRemindersWithoutOwner: 0,
				subAgentRowsNotPathV2: 2,
				outboxEntriesWithoutClass: 0,
				pendingDailyEntries: 0,
				legacyPendingPush: 0,
				runtimeAdmissionPredatesChain: 1,
				sessionEntriesPredateChain: 0,
			},
			{ subAgentRowsNotPathV2: 0 },
		);
		const result = await clientFor(operatorEnv).run(
			reportInput("legacy_tedi_runtime_shapes"),
		);
		expect(result).toMatchObject({
			complete: false,
			rows: [
				{ tedisInspected: 1, tedisUnavailable: 1, subAgentRowsNotPathV2: 2 },
			],
		});
	});

	it("counts an unreadable workspace store as unavailable and skips objects without storage", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
			const url = new URL(String(request));
			return url.pathname.endsWith("/objects")
				? Response.json({
						success: true,
						result: [
							{ id: "a", hasStoredData: true },
							{ id: "b", hasStoredData: true },
							{ id: "empty", hasStoredData: false },
						],
						result_info: {},
					})
				: Response.json({
						success: true,
						result: [
							{ id: "ns-other", class: "TenantStore" },
							{ id: "ns-workspace", class: "WorkspaceDO" },
						],
						result_info: { page: 1, total_pages: 1 },
					});
		});
		const sweepOwnSchemaVersions = vi.fn().mockResolvedValue({
			expectedVersion: 6,
			stores: [
				{
					objectId: "a",
					version: 5,
					unrecordedAlarm: 1_800_000_000_000,
					withheldTitles: { replaced: 2, restored: 1, kept: 3 },
				},
				{ objectId: "b", error: "unavailable" },
			],
		});
		const result = await runWorkspaceStoreLegacyShapes({
			context: {
				env: {
					PRODUCTION_REPORT_CF_API_TOKEN: "token",
					CF_ACCOUNT_ID: "account",
					WORKSPACE_RUNTIME: { sweepOwnSchemaVersions },
				},
			} as unknown as BaseContext,
			organizationId: ORG_ID,
			deadline: Date.now() + 10_000,
			now: new Date(),
		});
		expect(sweepOwnSchemaVersions).toHaveBeenCalledExactlyOnceWith(["a", "b"]);
		expect(result).toMatchObject({
			complete: false,
			rows: [
				{
					storesRead: 1,
					storesUnavailable: 1,
					storesBelowExpectedVersion: 1,
					alarmsWithoutDeadline: 1,
					latestAlarmWithoutDeadline: "2027-01-15T08:00:00.000Z",
					chatTitlesReplaced: 2,
					chatTitlesPutBack: 1,
					chatTitlesKeptWithShare: 3,
				},
			],
		});
	});

	it("rejects changed store counts before either owner opens and counts verified stores only", async () => {
		let savedId = "saved";
		let intentCount = 1;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
			const path = new URL(String(request)).pathname;
			return Response.json({
				success: true,
				result: path.endsWith("/objects")
					? Array.from(
							{ length: path.includes("/intent/") ? intentCount : 1 },
							(_, i) => ({ id: savedId + i, hasStoredData: true }),
						)
					: [
							{ id: "intent", class: "SessionIntentOwner" },
							{ id: "wallet", class: "McpSubscriptionDurableObject" },
						],
				result_info: { page: 1, total_pages: 1 },
			});
		});
		const inspect = vi.fn().mockResolvedValue("upgraded");
		const open = vi.fn(() => ({ fetch: async () => Response.json("current") }));
		const input = {
			context: {
				env: {
					PRODUCTION_REPORT_CF_API_TOKEN: "token",
					CF_ACCOUNT_ID: "account",
					INTENT_STORE_INSPECTION: { inspect },
					WALLET: { idFromString: (id: string) => id, get: open },
				},
			} as unknown as BaseContext,
			organizationId: ORG_ID,
			deadline: Date.now() + 10000,
			now: new Date(),
		};
		const progress = new Map<string, string>();
		Object.assign(input.context.env, {
			IDENTITY_ROUTING_KV: {
				get: async (key: string) => progress.get(key),
				put: async (key: string, value: string) => progress.set(key, value),
			},
		});
		const limits = { maxIntents: 13, maxSubscriptions: 1 };
		await expect(
			runStoreInspection(input, { ...limits, maxSubscriptions: 0 }, "approval"),
		).rejects.toThrow("inventory changed");
		const first = await runStoreInspection(input, limits, "approval");
		expect(open).not.toHaveBeenCalled();
		expect(inspect).not.toHaveBeenCalled();
		savedId = "replacement";
		await expect(
			runStoreInspection(
				{ ...input, cursor: first.nextCursor! },
				limits,
				"approval",
			),
		).rejects.toThrow("Previously seen store missing");
		savedId = "saved";
		intentCount = 12;
		const started = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(started);
		inspect.mockClear().mockImplementation(async () => {
			clock.mockReturnValue(started + 8000);
			return "current";
		});
		const budget = PRODUCTION_REPORTS.inspect_signin_wallet_stores.timeLimitMs;
		const page = await runStoreInspection(
			{ ...input, deadline: started + budget, cursor: first.nextCursor! },
			limits,
			"approval",
		);
		expect(page.complete).toBe(false);
		clock.mockRestore();
		const last = await runStoreInspection(
			{ ...input, deadline: Date.now() + budget, cursor: page.nextCursor! },
			limits,
			"approval",
		);
		expect(last.complete).toBe(false);
		intentCount = 13;
		const added = await runStoreInspection(
			{ ...input, cursor: last.nextCursor! },
			limits,
			"approval",
		);
		expect(added.rows).toMatchObject([{ inspected: 1, through: 14 }]);
		expect(added.complete).toBe(false);
		const verified = await runStoreInspection(
			{ ...input, cursor: added.nextCursor! },
			limits,
			"approval",
		);
		expect(verified.complete).toBe(true);
		expect(open).toHaveBeenCalledTimes(1);
		expect(inspect).toHaveBeenCalledTimes(intentCount);
		expect(new Set(inspect.mock.calls.map(([id]) => id)).size).toBe(
			intentCount,
		);
	});
	it("resumes namespace listing after the page cap and requires Cloudflare exhaustion metadata", async () => {
		const { clientFor } = await fixture();
		const client = clientFor({
			...operatorEnv,
			PRODUCTION_REPORT_CF_API_TOKEN: "test-token",
			CF_ACCOUNT_ID: "test-account",
		});
		let finalPageHasMetadata = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (request) => {
			const url = new URL(String(request));
			if (url.pathname.endsWith("/objects"))
				return Response.json({ success: true, result: [] });

			const page = Number(url.searchParams.get("page"));
			return Response.json({
				success: true,
				result: [{ id: `namespace-${page}` }],
				result_info:
					page < 11
						? { page, total_pages: 11 }
						: finalPageHasMetadata
							? { page, per_page: 100, total_count: 1001 }
							: { page },
			});
		});
		const input = reportInput("durable_object_inventory");
		const capped = await client.run(input);
		expect(capped).toMatchObject({
			complete: false,
			nextCursor: expect.any(String),
		});

		const resume = { ...input, cursor: capped.nextCursor! };
		const unproven = await client.run(resume);
		expect(unproven).toMatchObject({
			complete: false,
			nextCursor: resume.cursor,
		});

		finalPageHasMetadata = true;
		await expect(client.run(resume)).resolves.toMatchObject({
			complete: true,
			nextCursor: null,
			rows: [{ namespaceId: "namespace-11", partial: false }],
		});
	});

	it("adds tool calls up across mounts and never reports an unread day as zero", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) =>
			Response.json({
				data: String(init?.body).includes("toStartOfDay")
					? []
					: [{ name: "work.read_report", calls: "4" }],
			}),
		);
		const counted = (day: string) =>
			Response.json({
				databaseBytes: 4096,
				rows: [
					{ toolName: "list_production_reports", calls: 1 },
					{ toolName: "tedix__list_production_reports", calls: 2 },
					{ toolName: "acme__private_name", calls: day.endsWith("22") ? 5 : 0 },
				],
			});
		const result = await runProductionReport("gateway_tool_calls", {
			context: {
				env: {
					ANALYTICS_ENGINE_DATASET: "tedix_analytics_test",
					MCP_SERVICE: {
						fetch: async (request: Request) => {
							const { day } = (await request.json()) as { day: string };
							return day === "2026-11-23"
								? new Response(null, { status: 503 })
								: counted(day);
						},
					},
				},
			} as unknown as BaseContext,
			organizationId: ORG_ID,
			now: new Date("2026-11-25T08:00:00.000Z"),
		});
		expect(result.complete).toBe(false);
		expect(result.rows.slice(0, 3)).toMatchObject([
			{ day: "2026-11-22", counted: 8 },
			{ day: "2026-11-23", counted: null },
			{ day: "2026-11-24", counted: 3 },
		]);
		const tools = result.rows[3]?.tools;
		expect(tools).toContain("list_production_reports 6 2 0 0");
		expect(tools).toHaveLength(3);
		expect(JSON.stringify(result.rows)).not.toContain("private_name");
	});

	it("counts stored rows still in a legacy display shape", async () => {
		const { clientFor, db, engine } = await fixture();
		const now = new Date().toISOString();
		await unchecked(engine, () =>
			db.insert(workAttempts).values({
				id: "44444444-4444-4444-8444-444444444442",
				orgId: ORG_ID,
				workItemId: OTHER_WORK_ID,
				executorType: "tedi",
				executorId: "55555555-5555-4555-8555-555555555555",
				admissionId: "admission-2",
				runtimeState: "finished",
				attemptNumber: 1,
				startedAt: now,
				heartbeatAt: now,
				expiresAt: now,
				finishedAt: now,
				outcome: "succeeded",
				summary: "Delegated tedi returned a draft.",
			}),
		);
		const result = await clientFor(operatorEnv).run(
			reportInput("legacy_display_states"),
		);
		expect(result).toMatchObject({
			complete: true,
			rows: expect.arrayContaining([
				expect.objectContaining({ path: "mcp-28", rows: 1 }),
			]),
		});
	});

	it("counts stored legacy Work shapes without a failed statement", async () => {
		const { clientFor, db } = await fixture();
		await db
			.update(workItems)
			.set({
				acceptanceContract: { claims: [] } as never,
				metadata: { executor: { type: "external_agent", id: "old" } },
			})
			.where(eq(workItems.id, OTHER_WORK_ID));
		const result = await clientFor(operatorEnv).run(
			reportInput("work_item_legacy_shapes"),
		);
		expect(result.complete).toBe(true);
		expect(result.rows.filter((row) => row.error)).toEqual([]);
		const count = (check: string) =>
			result.rows.find((row) => row.check === check)?.count;
		expect(count("work_items.acceptance_contract.claims")).toBe(1);
		expect(count("work_items.metadata.executor")).toBe(1);
		expect(count("work_items.work_class NULL (all)")).toBe(2);
	});
});
