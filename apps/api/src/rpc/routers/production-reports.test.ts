import {
	kernelConversations,
	kernelRuntimeEvents,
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
import { createTestPostgres } from "@tedix/db/test/test-postgres";
import type { PostgresTestEngine } from "@tedix/db/test/test-postgres";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { runProductionReport } from "../../services/production-reports";
import * as catalogLinks from "../../services/production-reports-catalog-links";
import {
	runUnreadableSavedTurns,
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
	const { db, engine, url } = await migratedCoreFixture();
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
	const clientFor = (
		env: Record<string, string | Pick<Hyperdrive, "connectionString">> = {},
		orgId = ORG_ID,
		scopes = "mcp:work.read mcp:work.write",
	) =>
		createRouterClient(productionReportsContractRouter, {
			context: {
				db,
				env: { ENVIRONMENT: "test", ...env },
				url: new URL("https://api.tedix.test/rpc/productionReports"),
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": orgId,
					"X-Tedix-Tedi-Id": "55555555-5555-4555-8555-555555555555",
					"X-Tedix-Tedi-Scopes": scopes,
				}),
			} as unknown as BaseContext,
		});
	return { clientFor, db, engine, url };
}

describe("production logs", () => {
	afterEach(() => vi.restoreAllMocks());

	async function logsClients() {
		const { clientFor } = await fixture();
		return (operator = ORG_ID, scopes = "mcp:observe.read") =>
			clientFor(
				{
					PRODUCTION_REPORT_OPERATOR_ORGS: operator,
					CF_ACCOUNT_ID: "account",
					CF_OBSERVABILITY_TOKEN: "logs-token",
					PRODUCTION_REPORT_CF_API_TOKEN: "list-token",
				},
				ORG_ID,
				scopes,
			);
	}

	it("reaches Cloudflare only for the operator organization, the read scope and the fixed query", async () => {
		const clientFor = await logsClients();
		const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			Response.json({
				success: true,
				result: {
					run: { status: "COMPLETED" },
					events: {
						events: [
							{
								timestamp: 0,
								$metadata: { service: "tedix-api" },
								source: {
									message:
										"Bearer abcdefghijklmnop failed for person@example.com",
									privateField: "unreviewed",
								},
							},
						],
					},
				},
			}),
		);
		await expect(clientFor(OTHER_ORG_ID).queryLogs({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(clientFor(OTHER_ORG_ID).listWorkers({})).rejects.toMatchObject(
			{ code: "FORBIDDEN" },
		);
		await expect(
			clientFor(ORG_ID, "mcp:work.read").queryLogs({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			clientFor().queryLogs({ method: "DELETE", path: "/workers" } as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(fetched).not.toHaveBeenCalled();

		const result = await clientFor().queryLogs({ service: "tedix-api" });
		expect(fetched).toHaveBeenCalledOnce();
		expect(String(fetched.mock.calls[0]![0])).toBe(
			"https://api.cloudflare.com/client/v4/accounts/account/workers/observability/telemetry/query",
		);
		expect(result.rows).toEqual([
			expect.objectContaining({ service: "tedix-api" }),
		]);
		expect(JSON.stringify(result)).not.toMatch(
			/abcdefghijklmnop|person@example|unreviewed|logs-token/,
		);
	});

	it("reports an unfinished query as a failure, not as no events", async () => {
		const clientFor = await logsClients();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				success: true,
				result: { run: { status: "STARTED" }, events: { events: [] } },
			}),
		);
		await expect(clientFor().queryLogs({})).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});
});

describe("production reports", () => {
	afterEach(() => vi.restoreAllMocks());

	it("runs a catalog report for the runner's admitted Attempt and posts its receipt", async () => {
		const { clientFor, db } = await fixture();
		const result = await clientFor().run(reportInput("page_read_plans"));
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
				reportId: "page_read_plans",
				attemptId: ATTEMPT_ID,
			},
		});
	});

	it("refuses unlisted reports and Attempts outside the caller's Work or organization", async () => {
		const { clientFor, db } = await fixture();
		const client = clientFor();
		const input = reportInput("page_read_plans");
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

	it("requires the replica binding for the transport constraint status", async () => {
		const { clientFor, url } = await fixture();
		const platformEnv = {
			...operatorEnv,
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: url,
		};
		const input = reportInput("provider_execution_transport_constraint");
		await expect(clientFor(platformEnv).run(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("read-only Postgres replica binding"),
		});

		await expect(
			clientFor({
				...platformEnv,
				CORE_HYPERDRIVE_CACHED: { connectionString: "postgres://127.0.0.1:1" },
			}).run(input),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

		const replicaClient = clientFor({
			...platformEnv,
			CORE_HYPERDRIVE_CACHED: { connectionString: url },
		});
		await expect(replicaClient.run(input)).resolves.toMatchObject({
			rows: [{ database_time: expect.any(String), convalidated: true }],
			complete: true,
			receipt: { workItemId: WORK_ID, commentId: expect.any(String) },
		});
	});

	it("writes only for the granted executor after a person explicitly approves", async () => {
		const { clientFor, db, engine } = await fixture();
		const approvalRequestId = "66666666-6666-4666-8666-666666666666";
		const postgresEnv = { ...operatorEnv, CORE_STORE: "postgres" };
		const grant = (executorId: string) => ({
			...postgresEnv,
			PRODUCTION_WRITE_REPORT_GRANTS: JSON.stringify({
				repair_catalog_links: { approvalRequestId, executorId },
			}),
		});
		const repair = vi
			.spyOn(catalogLinks, "repairCatalogLinks")
			.mockResolvedValue({
				rows: [],
				complete: true,
				nextCursor: null,
				store: "postgres",
			});
		const input = reportInput("repair_catalog_links");
		const refused = async (env: Record<string, string>) =>
			expect(clientFor(env).run(input)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		await refused(postgresEnv);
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
		expect(repair).not.toHaveBeenCalled();
		await expect(clientFor(grant("runner")).run(input)).resolves.toMatchObject({
			complete: true,
		});
		expect(repair).toHaveBeenCalledOnce();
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
					withheldTitles: { replaced: 2, restored: 1, kept: 3 },
					servesItsStoredOwner: false,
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
					chatTitlesReplaced: 2,
					chatTitlesPutBack: 1,
					chatTitlesKeptWithShare: 3,
					storesWithOwner: 1,
					storesHoldingAnotherOwner: 1,
				},
			],
		});
	});

	it("goes on in the middle of a workspace store when it counts saved turns", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (request) =>
			Response.json({
				success: true,
				result: new URL(String(request)).pathname.endsWith("/objects")
					? ["a", "b", "c"].map((id) => ({ id, hasStoredData: true }))
					: [{ id: "ns-workspace", class: "WorkspaceDO" }],
				result_info: { page: 1, total_pages: 1 },
			}),
		);
		const counts = {
			chats: 20,
			savedTurns: 5,
			unreadable: 1,
			unreadableRunning: 0,
			unavailable: 0,
		};
		const savedTurnCounts = vi
			.fn()
			.mockResolvedValueOnce({
				counts,
				storesRead: 1,
				storesUnavailable: 0,
				next: { objectId: "b", after: "chat 20" },
			})
			.mockResolvedValueOnce({ counts, storesRead: 2, storesUnavailable: 0 });
		const result = await runUnreadableSavedTurns({
			context: {
				env: {
					PRODUCTION_REPORT_CF_API_TOKEN: "token",
					CF_ACCOUNT_ID: "account",
					WORKSPACE_RUNTIME: { savedTurnCounts },
				},
			} as unknown as BaseContext,
			organizationId: ORG_ID,
			deadline: Date.now() + 12_000,
			now: new Date(),
		});
		expect(savedTurnCounts.mock.calls).toEqual([
			[["a", "b", "c"], ""],
			[["b", "c"], "chat 20"],
		]);
		expect(result).toMatchObject({
			complete: true,
			nextCursor: null,
			rows: [{ storesRead: 3, chats: 40, savedTurns: 10, unreadable: 2 }],
		});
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

	it("resumes an inventory only from a cursor this version made", async () => {
		const { clientFor } = await fixture();
		const client = clientFor({
			...operatorEnv,
			PRODUCTION_REPORT_CF_API_TOKEN: "test-token",
			CF_ACCOUNT_ID: "test-account",
		});
		const read: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (value) => {
			const url = new URL(String(value));
			read.push(url.pathname);
			return Response.json(
				url.pathname.endsWith("/objects")
					? { success: true, result: [] }
					: {
							success: true,
							result: [{ id: "namespace-a" }, { id: "namespace-b" }],
							result_info: { page: 1, total_pages: 1 },
						},
			);
		});
		const input = reportInput("durable_object_inventory");
		await expect(
			client.run({ ...input, cursor: "page:1|namespace-b|" }),
		).resolves.toMatchObject({
			complete: true,
			rows: [{ namespaceId: "namespace-b" }],
		});

		read.length = 0;
		for (const cursor of ["page:1|||namespace-b|", "namespace-b|next"])
			await expect(client.run({ ...input, cursor })).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("without a cursor"),
			});
		expect(read).toEqual([]);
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
});
