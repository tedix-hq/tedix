import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { eq } from "drizzle-orm";
import { listWorkItemCommentPage } from "@tedix/db/queries/work-items/comments";
import * as targets from "@tedix/db/queries/retention-backlog-report";
import { organizations } from "@tedix/db/schema/organizations";
import { tediCallCosts } from "@tedix/db/schema/tedis";
import { workAttempts, workItems } from "@tedix/db/schema/work-items";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { productionReportsContractRouter } from "./production-reports";
import * as admin from "./tedis/runtime-admin";

const runner = vi.hoisted(() => ({
	agent: vi.fn<typeof import("./work-items-principal").verifiedExternalAgent>(),
}));
vi.mock("./work-items-principal", async (original) => {
	const actual = await original<typeof import("./work-items-principal")>();
	return { ...actual, verifiedExternalAgent: runner.agent };
});

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const WORK_ID = "33333333-3333-4333-8333-333333333331";
const OTHER_WORK_ID = "33333333-3333-4333-8333-333333333332";
const ATTEMPT_ID = "44444444-4444-4444-8444-444444444441";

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

async function fixture(env: Record<string, string> = {}) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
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
	await db.insert(workAttempts).values({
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
	});
	runner.agent.mockResolvedValue(agent);
	const client = createRouterClient(productionReportsContractRouter, {
		context: {
			db,
			env: { ENVIRONMENT: "test", DB: facade, ...env },
			organizationId: undefined,
			url: new URL("https://api.tedix.test/rpc/productionReports"),
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": ORG_ID,
				"X-Tedix-Tedi-Id": "55555555-5555-4555-8555-555555555555",
				"X-Tedix-Tedi-Scopes": "mcp:work.read mcp:work.write",
			}),
		} as unknown as BaseContext,
	});
	return { client, db };
}

describe("production reports", () => {
	it("runs a catalog report for the runner's admitted Attempt and posts its receipt", async () => {
		const { client, db } = await fixture();
		const result = await client.run({
			reportId: "agent_scorecard_query_plan",
			workItemId: WORK_ID,
			attemptId: ATTEMPT_ID,
		});
		expect(result).toMatchObject({ store: "d1", complete: true });
		expect(result.rows.map((row) => row.statement)).toEqual([
			"scorecard_history_attempts_30d",
			"scorecard_activity_attempts_24h",
			"scorecard_sessions_for_work_chunk",
		]);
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
		});
		expect(receipt?.body).toContain(
			`Production report receipt: \`agent_scorecard_query_plan\``,
		);
		expect(receipt?.metadata).toMatchObject({
			kind: "production_report_receipt",
			attemptId: ATTEMPT_ID,
		});
	});

	it("refuses ids outside the catalog, other Work, and callers without the Attempt", async () => {
		const { client, db } = await fixture();
		const run = (input: Record<string, unknown>) =>
			client.run({
				reportId: "agent_scorecard_query_plan",
				workItemId: WORK_ID,
				attemptId: ATTEMPT_ID,
				...input,
			} as Parameters<typeof client.run>[0]);
		await expect(
			run({ reportId: "select * from organizations" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(run({ workItemId: OTHER_WORK_ID })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		runner.agent.mockResolvedValue(null);
		await expect(run({})).rejects.toMatchObject({ code: "FORBIDDEN" });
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
		const refused = await fixture();
		const input = {
			reportId: "retention_backlog" as const,
			workItemId: WORK_ID,
			attemptId: ATTEMPT_ID,
		};
		await expect(refused.client.run(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const { reports } = await refused.client.list({});
		expect(
			reports.find((report) => report.id === "retention_backlog"),
		).toMatchObject({ available: false });

		const { client } = await fixture({
			PRODUCTION_REPORT_OPERATOR_ORGS: `other-org, ${ORG_ID}`,
		});
		const result = await client.run(input);
		expect(result.complete).toBe(true);
		expect(result.rows.find((row) => row.table === "audit_events")).toEqual({
			table: "audit_events",
			store: "d1",
			policy: "active",
			keepDays: 90,
			estimatedRows: 0,
			eligibleRows: 0,
			oldestDay: null,
		});
	});

	it("does not certify an empty reminder inventory when a runtime reports a schedule error", async () => {
		const { client } = await fixture({
			PRODUCTION_REPORT_OPERATOR_ORGS: ORG_ID,
		});
		const page = vi
			.spyOn(targets, "listTediRuntimeTargetsPage")
			.mockResolvedValue([
				{ id: "one", slug: "one" },
				{ id: "two", slug: "two" },
			]);
		const read = vi
			.spyOn(admin, "agentAdminFetch")
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: { ok: true, schedules: [] },
			})
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: { ok: true, schedules: [], error: "read failed" },
			});
		try {
			const result = await client.run({
				reportId: "legacy_guest_reminder_targets",
				workItemId: WORK_ID,
				attemptId: ATTEMPT_ID,
			});
			expect(result).toMatchObject({
				complete: false,
				rows: [
					{ tedisInspected: 1, tedisUnavailable: 1, legacyHashedTargets: 0 },
				],
			});
		} finally {
			read.mockRestore();
			page.mockRestore();
		}
	});

	it("resumes namespace listing after the page cap and requires Cloudflare exhaustion metadata", async () => {
		const { client } = await fixture({
			PRODUCTION_REPORT_OPERATOR_ORGS: ORG_ID,
			PRODUCTION_REPORT_CF_API_TOKEN: "test-token",
			CF_ACCOUNT_ID: "test-account",
		});
		const namespacePages: number[] = [];
		let finalPageHasMetadata = false;
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (request) => {
				const url = new URL(String(request));
				if (url.pathname.endsWith("/objects"))
					return Response.json({ success: true, result: [] });

				const page = Number(url.searchParams.get("page"));
				namespacePages.push(page);
				const result =
					page === 1
						? Array.from({ length: 100 }, (_, index) => ({
								id: `first-${index}`,
							}))
						: [{ id: `namespace-${page}` }];
				return Response.json({
					success: true,
					result,
					result_info:
						page < 11
							? { page, total_pages: 11 }
							: finalPageHasMetadata
								? { page, per_page: 100, total_count: 1001 }
								: { page },
				});
			});
		const input = {
			reportId: "durable_object_inventory" as const,
			workItemId: WORK_ID,
			attemptId: ATTEMPT_ID,
		};
		try {
			const capped = await client.run(input);
			expect(namespacePages).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
			expect(capped).toMatchObject({
				complete: false,
				nextCursor: expect.any(String),
			});
			expect(capped.rows.at(-1)?.namespaceId).toBe("namespace-10");

			const cursor = capped.nextCursor!;
			const unproven = await client.run({ ...input, cursor });
			expect(unproven).toMatchObject({ complete: false, nextCursor: cursor });

			finalPageHasMetadata = true;
			const complete = await client.run({ ...input, cursor });
			expect(namespacePages.slice(10)).toEqual([11, 11]);
			expect(complete).toMatchObject({
				complete: true,
				nextCursor: null,
				rows: [{ namespaceId: "namespace-11", partial: false }],
			});
		} finally {
			fetch.mockRestore();
		}
	});

	it("reads every legacy billing check without a failed statement", async () => {
		const { client, db } = await fixture({
			PRODUCTION_REPORT_OPERATOR_ORGS: ORG_ID,
		});
		const call = {
			orgId: ORG_ID,
			gatewayId: "llm",
			model: "test-model",
		};
		await db.insert(tediCallCosts).values([
			{
				...call,
				id: "late-unreserved",
				gatewayLogId: "gateway-log-unreserved",
				snapshotAt: "2026-11-22T23:59:00.000Z",
				createdAt: "2026-11-23 00:01:00",
			},
			{
				...call,
				id: "earlier-unreserved",
				gatewayLogId: "gateway-log-earlier",
				snapshotAt: "2026-11-22T23:58:00.000Z",
				createdAt: "2026-11-22 23:59:00",
			},
			{
				...call,
				id: "wallet-backed",
				gatewayLogId: "gateway-log-wallet",
				billingReservationId: "wallet-hold",
				snapshotAt: "2026-12-01T00:00:00.000Z",
				createdAt: "2026-12-01 00:00:01",
			},
		]);
		const result = await client.run({
			reportId: "legacy_billing_retirement",
			workItemId: WORK_ID,
			attemptId: ATTEMPT_ID,
		});
		expect(result.complete).toBe(true);
		expect(result.rows.filter((row) => row.error)).toEqual([]);
		expect(result.rows).toContainEqual({
			check: "unreserved_token_calls_ingested_since_cutover",
			calls: 1,
			charged: 0,
			quarantined: 0,
			newestSnapshotAt: "2026-11-22T23:59:00.000Z",
		});
	});

	it("counts stored rows still in a legacy display shape", async () => {
		const { client, db } = await fixture({
			PRODUCTION_REPORT_OPERATOR_ORGS: ORG_ID,
		});
		const now = new Date().toISOString();
		await db.insert(workAttempts).values({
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
		});
		const result = await client.run({
			reportId: "legacy_display_states",
			workItemId: WORK_ID,
			attemptId: ATTEMPT_ID,
		});
		expect(result).toMatchObject({ store: "d1", complete: true });
		expect(result.rows.map((row) => [row.path, row.rows])).toEqual([
			["mcp-28", 1],
			["clients-20", 0],
			["clients-21", 0],
			["clients-21", 0],
			["clients-21", 0],
			["clients-21", 0],
			["clients-21", 0],
		]);
	});
	it("counts every legacy Work shape without a failed statement", async () => {
		const { client, db } = await fixture({
			PRODUCTION_REPORT_OPERATOR_ORGS: ORG_ID,
		});
		await db
			.update(workItems)
			.set({
				acceptanceContract: { claims: [] } as never,
				metadata: { executor: { type: "external_agent", id: "old" } },
			})
			.where(eq(workItems.id, OTHER_WORK_ID));
		const result = await client.run({
			reportId: "work_item_legacy_shapes",
			workItemId: WORK_ID,
			attemptId: ATTEMPT_ID,
		});
		expect(result.complete).toBe(true);
		expect(result.rows.filter((row) => row.error)).toEqual([]);
		const count = (check: string) =>
			result.rows.find((row) => row.check === check)?.count;
		expect(count("work_items.acceptance_contract.claims")).toBe(1);
		expect(count("work_items.metadata.executor")).toBe(1);
		expect(count("work_items.work_class NULL (all)")).toBe(2);
	});
});
