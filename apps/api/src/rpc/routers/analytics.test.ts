import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	buildDelegationChain,
	mapAuditActivityRows,
	unresolvedPrincipal,
} from "../../lib/audit-activity";
import { R2SqlQueryError } from "../../lib/r2-sql";
import type { BaseContext } from "../orpc";
import { analyticsContractRouter } from "./analytics";

const mocks = vi.hoisted(() => ({
	getOrganizationById: vi.fn(),
	getOrganizationIdForApp: vi.fn(),
	getOrganizationIdsForApps: vi.fn(),
	resolveActiveProviderInstallationForOutcome: vi.fn(),
	listEmbeddedAttentionReviews: vi.fn(),
	listEmbeddedProviderActivity: vi.fn(),
	trackEmbeddedAttentionOutcome: vi.fn(),
	trackEmbeddedAttentionOutcomes: vi.fn(),
	trackWidgetEvents: vi.fn(),
	hasCodemodeAEConfig: vi.fn(),
	hasAEConfig: vi.fn(),
	getExternalAgentValidationSloFromAE: vi.fn(),
	queryCodemodeAnalyticsSummary: vi.fn(),
	getTediById: vi.fn(),
	listTediObservabilityRows: vi.fn(),
	listSkillRetrievalUtility: vi.fn(),
	insertAuditEvent: vi.fn(),
	getToolCallPayloadsFromR2: vi.fn(),
}));

vi.mock("@tedix/db/queries/organizations", () => ({
	getOrganizationById: mocks.getOrganizationById,
}));

vi.mock("@tedix/db/queries/analytics", () => ({
	getOrganizationIdForApp: mocks.getOrganizationIdForApp,
	getOrganizationIdsForApps: mocks.getOrganizationIdsForApps,
	listEmbeddedAttentionReviews: mocks.listEmbeddedAttentionReviews,
	listEmbeddedProviderActivity: mocks.listEmbeddedProviderActivity,
	trackEmbeddedAttentionOutcome: mocks.trackEmbeddedAttentionOutcome,
	trackEmbeddedAttentionOutcomes: mocks.trackEmbeddedAttentionOutcomes,
	trackWidgetEvents: mocks.trackWidgetEvents,
}));

vi.mock("@tedix/db/queries/provider-installations", () => ({
	resolveActiveProviderInstallationForOutcome:
		mocks.resolveActiveProviderInstallationForOutcome,
}));

vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediById: mocks.getTediById,
	getTediByIdForOrganization: async (
		db: unknown,
		tediId: string,
		organizationId: string,
	) => {
		const tedi = await mocks.getTediById(db, tediId);
		return tedi?.organizationId === organizationId ? tedi : undefined;
	},
}));

vi.mock("@tedix/db/queries/tedi-observability", () => ({
	listTediObservabilityRows: mocks.listTediObservabilityRows,
}));

vi.mock("@tedix/db/queries/skill-retrieval-utility", () => ({
	listSkillRetrievalUtility: mocks.listSkillRetrievalUtility,
}));

vi.mock("@tedix/db/queries/audit", () => ({
	insertAuditEvent: mocks.insertAuditEvent,
}));

vi.mock("../../lib/analytics-engine-query", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../../lib/analytics-engine-query")>();
	return {
		...original,
		hasAEConfig: mocks.hasAEConfig,
	};
});

vi.mock("../../lib/analytics-engine-protocol", async (importOriginal) => {
	const original =
		await importOriginal<
			typeof import("../../lib/analytics-engine-protocol")
		>();
	return {
		...original,
		getExternalAgentValidationSloFromAE:
			mocks.getExternalAgentValidationSloFromAE,
	};
});

vi.mock("../../lib/analytics-engine-codemode", async (importOriginal) => {
	const original =
		await importOriginal<
			typeof import("../../lib/analytics-engine-codemode")
		>();
	return {
		...original,
		hasCodemodeAEConfig: mocks.hasCodemodeAEConfig,
		queryCodemodeAnalyticsSummary: mocks.queryCodemodeAnalyticsSummary,
	};
});

vi.mock("../../lib/r2-sql", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../lib/r2-sql")>();
	return {
		...original,
		getToolCallPayloadsFromR2: mocks.getToolCallPayloadsFromR2,
	};
});

const APP_ID = "5eed0020-0000-4000-8000-000000000020";
const ORG_ID = "aff11111-1111-4111-8111-111111111111";

/** Each awaited select builder resolves to the next `dbAll` result. */
function selectChain(dbAll: ReturnType<typeof vi.fn>) {
	const chain: Record<string, unknown> = {};
	for (const method of ["from", "where", "orderBy", "limit", "groupBy"])
		chain[method] = () => chain;
	chain.then = (
		resolve: (rows: unknown) => unknown,
		reject: (error: unknown) => unknown,
	) => Promise.resolve(dbAll()).then(resolve, reject);
	return chain;
}

function createContext(dbAll = vi.fn()): BaseContext {
	return {
		authType: "user",
		db: {
			all: dbAll,
			select: () => selectChain(dbAll),
		} as unknown as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/analytics"),
		user: {
			aud: "test",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			sub: "user-1",
			dct: "tenant-1",
			permissions: ["analytics:read"],
			roles: [],
		},
	};
}

function createClient(context: BaseContext) {
	return createRouterClient(analyticsContractRouter, { context });
}

describe("analytics router freshness", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useRealTimers();
		mocks.getOrganizationIdForApp.mockResolvedValue(ORG_ID);
		mocks.getTediById.mockResolvedValue({
			id: "55555555-5555-4555-8555-555555555555",
			organizationId: ORG_ID,
		});
		mocks.listTediObservabilityRows.mockResolvedValue({
			runtimeEvents: [],
			auditEvents: [],
			runtimeTruncated: false,
			auditTruncated: false,
		});
		mocks.insertAuditEvent.mockResolvedValue("receipt");
	});

	it("rejects widget events when the app has no organization", async () => {
		mocks.getOrganizationIdsForApps.mockResolvedValue(new Map());
		const context = createContext();
		context.user = undefined;
		context.authType = undefined;
		context.headers = new Headers({ "X-Service-Binding": "true" });

		await expect(
			createClient(context).trackWidgetEvents({
				expectedAppId: APP_ID,
				events: [
					{
						id: crypto.randomUUID(),
						appId: APP_ID,
						sessionId: "test-session",
						eventType: "item_click",
					},
				],
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: `Missing organizationId for widget event (appId: ${APP_ID})`,
		});
		expect(mocks.trackWidgetEvents).not.toHaveBeenCalled();
	});

	it("records embedded attention only for matching signed installation authority", async () => {
		mocks.resolveActiveProviderInstallationForOutcome.mockResolvedValue({
			id: "33333333-3333-4333-8333-333333333333",
			providerAppId: APP_ID,
		});
		const serviceContext = createContext();
		serviceContext.user = undefined;
		serviceContext.authType = undefined;
		serviceContext.headers = new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Org-Id": ORG_ID,
			"X-Tedix-Tedi-Id": "55555555-5555-4555-8555-555555555555",
		});
		serviceContext.url = new URL("https://api/rpc/analytics");
		const client = createClient(serviceContext);
		await expect(
			client.trackEmbeddedAttentionOutcome({
				id: "77777777-7777-4777-8777-777777777777",
				installationId: "33333333-3333-4333-8333-333333333333",
				providerAppId: APP_ID,
				hostOrganizationId: "1",
				hostUserId: "6190",
				origin: "https://staging.acme.example",
				sessionId: "embed:opaque",
				eventType: "open",
				attentionRef: "attn_0123456789abcdef0123456789abcdef",
			}),
		).resolves.toEqual({ success: true });
		expect(
			mocks.resolveActiveProviderInstallationForOutcome,
		).toHaveBeenCalledWith(expect.anything(), {
			installationId: "33333333-3333-4333-8333-333333333333",
			providerAppId: APP_ID,
			customerOrganizationId: ORG_ID,
			primaryTediId: "55555555-5555-4555-8555-555555555555",
			externalTenantId: "1",
			allowedOrigin: "https://staging.acme.example",
		});
		expect(mocks.trackEmbeddedAttentionOutcome).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORG_ID,
				appId: APP_ID,
				eventType: "attention_open",
				widgetKey: "attn_0123456789abcdef0123456789abcdef",
				metadata: {
					installationId: "33333333-3333-4333-8333-333333333333",
					tediId: "55555555-5555-4555-8555-555555555555",
					hostOrganizationId: "1",
					hostUserId: "6190",
					origin: "https://staging.acme.example",
				},
			}),
		);
	});

	it("rejects attention outcomes when installation authority does not match", async () => {
		mocks.resolveActiveProviderInstallationForOutcome.mockResolvedValue(
			undefined,
		);
		const serviceContext = createContext();
		serviceContext.user = undefined;
		serviceContext.authType = undefined;
		serviceContext.headers = new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Org-Id": ORG_ID,
			"X-Tedix-Tedi-Id": "55555555-5555-4555-8555-555555555555",
		});
		serviceContext.url = new URL("https://api/rpc/analytics");
		await expect(
			createClient(serviceContext).trackEmbeddedAttentionOutcome({
				id: "77777777-7777-4777-8777-777777777777",
				installationId: "33333333-3333-4333-8333-333333333333",
				providerAppId: APP_ID,
				hostOrganizationId: "8042",
				hostUserId: "6190",
				origin: "https://staging.acme.example",
				sessionId: "embed:opaque",
				eventType: "impression",
				attentionRef: "attn_0123456789abcdef0123456789abcdef",
			}),
		).rejects.toThrow(/does not match an active installation/);
		expect(mocks.trackEmbeddedAttentionOutcome).not.toHaveBeenCalled();
	});

	it("marks only fresh current refs with this signed actor's prior review as still open", async () => {
		mocks.resolveActiveProviderInstallationForOutcome.mockResolvedValue({
			id: "33333333-3333-4333-8333-333333333333",
			providerAppId: APP_ID,
		});
		mocks.listEmbeddedAttentionReviews.mockResolvedValue([
			{
				attentionRef: "attn_0123456789abcdef0123456789abcdef",
				reviewedAt: "2026-08-31 03:18:37",
			},
		]);
		const serviceContext = createContext();
		serviceContext.user = undefined;
		serviceContext.authType = undefined;
		serviceContext.headers = new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Org-Id": ORG_ID,
			"X-Tedix-Tedi-Id": "55555555-5555-4555-8555-555555555555",
		});
		serviceContext.url = new URL("https://api/rpc/analytics");

		await expect(
			createClient(serviceContext).correlateEmbeddedAttentionFollowUps({
				installationId: "33333333-3333-4333-8333-333333333333",
				providerAppId: APP_ID,
				hostOrganizationId: "1",
				hostUserId: "6190",
				origin: "https://staging.acme.example",
				sessionId: "embed:opaque",
				sourceGeneratedAt: "2026-08-31T04:00:00.000Z",
				attentionRefs: ["attn_0123456789abcdef0123456789abcdef"],
			}),
		).resolves.toEqual({
			items: [
				{
					attentionRef: "attn_0123456789abcdef0123456789abcdef",
					state: "still_open",
					reviewedAt: "2026-08-31T03:18:37.000Z",
				},
			],
		});
		expect(mocks.listEmbeddedAttentionReviews).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORG_ID,
				installationId: "33333333-3333-4333-8333-333333333333",
				hostOrganizationId: "1",
				hostUserId: "6190",
			}),
		);
		expect(mocks.trackEmbeddedAttentionOutcomes).toHaveBeenCalledWith(
			expect.anything(),
			[
				expect.objectContaining({
					eventType: "attention_still_open",
					widgetKey: "attn_0123456789abcdef0123456789abcdef",
					metadata: expect.objectContaining({
						hostOrganizationId: "1",
						hostUserId: "6190",
						sourceGeneratedAt: "2026-08-31T04:00:00.000Z",
					}),
				}),
			],
		);
	});

	it("rejects cross-org app freshness reads", async () => {
		mocks.getOrganizationIdForApp.mockResolvedValue(
			"bff22222-2222-4222-8222-222222222222",
		);
		const dbAll = vi.fn();
		const client = createClient(createContext(dbAll));

		await expect(client.getAppFreshness({ appId: APP_ID })).rejects.toThrow(
			"You do not have access to this app",
		);
		expect(dbAll).not.toHaveBeenCalled();
	});

	it("fails instead of returning zeros when Analytics Engine rejects a query", async () => {
		mocks.hasAEConfig.mockReturnValue(true);
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response("Too many requests", { status: 429 })) as typeof fetch;
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const client = createClient(createContext());
			await expect(
				client.getMetrics({
					appId: APP_ID,
					from: "2026-12-13T00:00:00.000Z",
					to: "2026-12-14T00:00:00.000Z",
				}),
			).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
			expect(errorLog).toHaveBeenCalledWith(
				"[Analytics] AE query failed",
				expect.objectContaining({
					phase: "getMetrics",
					query: "code_execution_ids",
					status: 429,
				}),
			);
		} finally {
			globalThis.fetch = realFetch;
			errorLog.mockRestore();
		}
	});
});

describe("tedi observability snapshot", () => {
	const TEDI_ID = "55555555-5555-4555-8555-555555555555";
	const OTHER_ORG_ID = "bff22222-2222-4222-8222-222222222222";
	const FROM = "2026-09-03T00:00:00.000Z";
	const TO = "2026-09-03T01:00:00.000Z";

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getTediById.mockResolvedValue({
			id: TEDI_ID,
			organizationId: ORG_ID,
		});
		mocks.insertAuditEvent.mockResolvedValue("ignored");
		mocks.listTediObservabilityRows.mockResolvedValue({
			runtimeEvents: [
				{
					id: "runtime-1",
					kind: "tool.failed",
					runId: "run-1",
					traceId: "trace-1",
					payload: {
						toolName: "gmail_send",
						durationMs: 125,
						input: "secret request content",
						output: "secret response content",
					},
					createdAt: "2026-09-03T00:30:00.000Z",
				},
			],
			auditEvents: [
				{
					id: "audit-1",
					action: "mcp.tool.execute",
					resourceType: "tool",
					resourceId: "gmail_send",
					metadata: { requestBody: "secret audit content" },
					timestamp: new Date("2026-09-03T00:31:00.000Z"),
				},
			],
			runtimeTruncated: false,
			auditTruncated: false,
		});
	});

	it("returns a content-free snapshot and records a receipt", async () => {
		const result = await createClient(
			createContext(),
		).getTediObservabilitySnapshot({
			tediId: TEDI_ID,
			from: FROM,
			to: TO,
			limit: 50,
		});

		expect(mocks.listTediObservabilityRows).toHaveBeenCalledWith(
			expect.anything(),
			{
				organizationId: ORG_ID,
				tediId: TEDI_ID,
				from: FROM,
				to: TO,
				limit: 50,
			},
		);
		expect(result.metrics).toMatchObject({
			runtimeEvents: 1,
			auditEvents: 1,
			invocations: 1,
			failedInvocations: 1,
			traceCount: 1,
			averageInvocationDurationMs: 125,
		});
		expect(result.invocations[0]).toMatchObject({
			toolName: "gmail_send",
			outcome: "failure",
			traceId: "trace-1",
		});
		expect(JSON.stringify(result)).not.toContain("secret");
		expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				id: result.auditReceiptId,
				organizationId: ORG_ID,
				action: "observability.snapshot.read",
				resourceType: "tedi",
				resourceId: TEDI_ID,
			}),
		);
	});

	it("rejects a cross-tenant tedi before reading observability rows", async () => {
		mocks.getTediById.mockResolvedValue({
			id: TEDI_ID,
			organizationId: OTHER_ORG_ID,
		});
		await expect(
			createClient(createContext()).getTediObservabilitySnapshot({
				tediId: TEDI_ID,
				from: FROM,
				to: TO,
				limit: 10,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.listTediObservabilityRows).not.toHaveBeenCalled();
		expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
	});

	it("allows an analytics-scoped tedi to read only its own snapshot", async () => {
		mocks.getOrganizationById.mockResolvedValue({ id: ORG_ID });
		const context = createContext();
		context.user = undefined;
		context.authType = undefined;
		context.organizationId = undefined;
		context.headers = new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Org-Id": ORG_ID,
			"X-Tedix-Tedi-Id": TEDI_ID,
			"X-Tedix-Tedi-Scopes": "analytics:read",
		});
		await expect(
			createClient(context).getTediObservabilitySnapshot({
				tediId: TEDI_ID,
				from: FROM,
				to: TO,
				limit: 10,
			}),
		).resolves.toMatchObject({ tediId: TEDI_ID });

		mocks.getTediById.mockResolvedValue({
			id: "66666666-6666-4666-8666-666666666666",
			organizationId: ORG_ID,
		});
		await expect(
			createClient(context).getTediObservabilitySnapshot({
				tediId: "66666666-6666-4666-8666-666666666666",
				from: FROM,
				to: TO,
				limit: 10,
			}),
		).rejects.toThrow("Access denied to this tedi");
	});

	it("requires analytics read authority", async () => {
		const context = createContext();
		context.user = { ...context.user!, permissions: [] };
		await expect(
			createClient(context).getTediObservabilitySnapshot({
				tediId: TEDI_ID,
				from: FROM,
				to: TO,
				limit: 10,
			}),
		).rejects.toThrow("Required: analytics:read");
		expect(mocks.getTediById).not.toHaveBeenCalled();
	});

	it("rejects an unbounded time window", async () => {
		await expect(
			createClient(createContext()).getTediObservabilitySnapshot({
				tediId: TEDI_ID,
				from: "2026-09-01T00:00:00.000Z",
				to: TO,
				limit: 10,
			}),
		).rejects.toThrow("no longer than 24 hours");
		expect(mocks.getTediById).not.toHaveBeenCalled();
	});
});

describe("skill retrieval utility", () => {
	const tediId = "55555555-5555-4555-8555-555555555555";
	const from = "2026-09-24T00:00:00.000Z";
	const to = "2026-09-24T01:00:00.000Z";

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getTediById.mockResolvedValue({ id: tediId, organizationId: ORG_ID });
		mocks.insertAuditEvent.mockResolvedValue("ignored");
		mocks.listSkillRetrievalUtility.mockResolvedValue({
			rows: [
				{
					injectionEventId: `${tediId}:chat:turn-1:skill-retrieval:0`,
					turnRunId: `${tediId}:chat:turn-1`,
					conversationId: null,
					skillId: "88888888-8888-4888-8888-888888888888",
					injectedAt: "2026-09-24T00:30:00.000Z",
					status: "unknown",
					skillRunId: null,
				},
			],
			truncated: false,
		});
	});

	it("returns unknown for injection without verified execution and audits the read", async () => {
		const result = await createClient(createContext()).getSkillRetrievalUtility(
			{
				tediId,
				from,
				to,
				limit: 20,
			},
		);
		expect(result.metrics).toEqual({
			injected: 1,
			verifiedSuccess: 0,
			verifiedFailure: 0,
			unknown: 1,
		});
		expect(result.rows[0]).toMatchObject({
			injectionEventId: `${tediId}:chat:turn-1:skill-retrieval:0`,
			turnRunId: `${tediId}:chat:turn-1`,
		});
		expect(mocks.listSkillRetrievalUtility).toHaveBeenCalledWith(
			expect.anything(),
			{
				organizationId: ORG_ID,
				tediId,
				from,
				to,
				limit: 20,
			},
		);
		expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ action: "skill.retrieval_utility.read" }),
		);
	});

	it("rejects cross-tenant access before reading rows", async () => {
		mocks.getTediById.mockResolvedValue({
			id: tediId,
			organizationId: "bff22222-2222-4222-8222-222222222222",
		});
		await expect(
			createClient(createContext()).getSkillRetrievalUtility({
				tediId,
				from,
				to,
				limit: 20,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.listSkillRetrievalUtility).not.toHaveBeenCalled();
	});
});

describe("activity attribution display", () => {
	it("treats an audit actor with an anonymous type and a distinct ID as resolved", () => {
		const [item] = mapAuditActivityRows([
			{
				action: "mcp.access.denied",
				actorId: "anon-123",
				actorType: "anonymous",
				resourceId: null,
				timestamp: 1781113895,
				appId: null,
				durationMs: null,
				errorCode: null,
				executionId: null,
				traceId: null,
				clientId: null,
			},
		]);

		expect(item.actor).toMatchObject({
			id: "anon-123",
			type: "anonymous",
			unresolved: false,
		});
		expect(item.identityCoverage.warnings).not.toContain("actor_unresolved");
	});

	it("redacts long client identifiers in display labels and summaries", () => {
		const actor = unresolvedPrincipal("tedi-1", "tedi");
		const chain = buildDelegationChain({
			mode: "agent",
			actor,
			subject: actor,
			agent: actor,
			clientId:
				"UDM5d1dZRlVxUExnSjYzanJqYnRvaW43UlFiWDpUUEEzRVBIemVYdDlDV3JiZHgzYmlNeHpBYVl2YVEj",
		});

		expect(chain.client).toEqual({
			id: "UDM5d1dZRlVxUExnSjYzanJqYnRvaW43UlFiWDpUUEEzRVBIemVYdDlDV3JiZHgzYmlNeHpBYVl2YVEj",
			label: "UDM5d1...YVEj",
		});
		expect(chain.summary).toBe("tedi-1 via UDM5d1...YVEj");
	});
});

describe("activity review trace evidence", () => {
	it("forbids recent activity when the caller has no organization", async () => {
		const context = createContext();
		delete context.organizationId;

		await expect(
			createClient(context).getRecentActivity({}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Organization context required. Use an org-scoped token.",
		});
	});

	it("summarizes denied MCP security episodes even when another audit timestamp is invalid", async () => {
		const dbAll = vi
			.fn()
			.mockResolvedValueOnce([
				{
					action: "mcp.tool.execute",
					actorId: "other-service",
					actorType: "service",
					resourceId: null,
					timestamp: "garbage",
					appId: null,
					durationMs: null,
					errorCode: null,
					executionId: null,
					traceId: null,
					clientId: null,
				},
				{
					action: "mcp.access.denied",
					actorId: "tedix-mcp",
					actorType: "service",
					resourceId: "run_tedi_turn",
					timestamp: 1781113895,
					appId: null,
					durationMs: null,
					errorCode: "insufficient_scope",
					executionId: null,
					traceId: "trace-denied",
					clientId: "codex-client",
					subjectUserId: null,
					agentTediId: null,
					oauthClientId: "codex-client",
					delegationMode: "direct",
					denialReason: "insufficient_scope",
					httpStatus: 403,
					mcpMethod: "tools/call",
					riskTier: "external_side_effect",
				},
			])
			.mockResolvedValueOnce([]);
		const client = createClient(createContext(dbAll));

		const result = await client.getHumanActivityReview({
			from: "2026-06-10T00:00:00.000Z",
			to: "2026-06-10T23:59:59.000Z",
			limit: 2,
		});

		expect(result.groups).toHaveLength(1);
		expect(result.groups[0]).toMatchObject({
			title: "Tedix MCP was denied Run Tedi Turn",
			securityPosture: {
				disposition: "denied",
				executedEvents: 0,
				deniedEvents: 1,
				denialReasons: ["insufficient_scope"],
				mcpMethods: ["tools/call"],
				riskTiers: ["external_side_effect"],
				unknownRiskEvents: 0,
			},
		});
		expect(result.coverage.securityPosture).toEqual({
			executedGroups: 0,
			deniedGroups: 1,
			mixedGroups: 0,
			executedEvents: 0,
			deniedEvents: 1,
			unknownRiskEvents: 0,
			denialReasons: ["insufficient_scope"],
		});
	});

	it("returns trace events when the R2 payload join fails", async () => {
		const dbAll = vi.fn().mockResolvedValue([
			{
				action: "mcp.tool.execute",
				actorId: "tedix-mcp",
				actorType: "service",
				resourceId: "get_info",
				timestamp: 1781113895,
				appId: null,
				durationMs: 8,
				errorCode: null,
				executionId: "exec-info",
				traceId: "trace-payload-fail",
				clientId: "tedix-os",
				subjectUserId: null,
				agentTediId: null,
				oauthClientId: null,
				delegationMode: "direct",
			},
		]);
		const context = createContext(dbAll);
		context.env = {
			ENVIRONMENT: "test",
			R2_SQL_WAREHOUSE: "warehouse",
			CF_ACCOUNT_ID: "account",
			CF_R2_SQL_TOKEN: "token",
		} as CloudflareEnv;
		mocks.getToolCallPayloadsFromR2.mockRejectedValue(
			new Error("R2 SQL query failed: column not found"),
		);
		const client = createClient(context);

		const result = await client.getTraceActivity({
			traceId: "trace-payload-fail",
		});

		expect(result.payloads).toEqual([]);
		expect(result.payloadsConfigured).toBe(true);
		expect(result.events).toHaveLength(1);
		expect(result.events[0]).toMatchObject({
			traceId: "trace-payload-fail",
			toolName: "get_info",
		});
	});

	it("reports payloads as not configured when the R2 SQL store is missing", async () => {
		const context = createContext(vi.fn().mockResolvedValue([]));
		context.env = {
			ENVIRONMENT: "test",
			R2_SQL_WAREHOUSE: "warehouse",
			CF_ACCOUNT_ID: "account",
			CF_R2_SQL_TOKEN: "token",
		} as CloudflareEnv;
		mocks.getToolCallPayloadsFromR2.mockRejectedValue(
			new R2SqlQueryError("R2 SQL HTTP request failed", 404),
		);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const client = createClient(context);

		const trace = await client.getTraceActivity({ traceId: "trace-missing" });
		const payloads = await client.getToolCallPayloads({
			traceId: "trace-missing",
		});

		expect(trace.payloadsConfigured).toBe(false);
		expect(payloads).toEqual({ payloads: [], configured: false });
		expect(error).not.toHaveBeenCalled();
		error.mockRestore();
	});

	it("rejects a malformed payload id as a bad request, not a query failure", async () => {
		const context = createContext(vi.fn().mockResolvedValue([]));
		context.env = {
			ENVIRONMENT: "test",
			R2_SQL_WAREHOUSE: "warehouse",
			CF_ACCOUNT_ID: "account",
			CF_R2_SQL_TOKEN: "token",
		} as CloudflareEnv;
		const original =
			await vi.importActual<typeof import("../../lib/r2-sql")>(
				"../../lib/r2-sql",
			);
		mocks.getToolCallPayloadsFromR2.mockImplementation(
			original.getToolCallPayloadsFromR2,
		);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const client = createClient(context);

		await expect(
			client.getToolCallPayloads({ traceId: "00-not a trace id" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const trace = await client.getTraceActivity({ traceId: "not a trace id" });

		expect(trace.payloads).toEqual([]);
		expect(error).not.toHaveBeenCalled();
		error.mockRestore();
	});
});

describe("codemode analytics summary", () => {
	const FROM = "2026-06-01T00:00:00.000Z";
	const TO = "2026-06-25T23:59:59.000Z";

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getOrganizationIdForApp.mockResolvedValue(ORG_ID);
	});

	it("returns codemode summary scoped to caller org", async () => {
		mocks.hasCodemodeAEConfig.mockReturnValue(true);
		const summary = {
			byNamespace: [
				{
					namespace: "gmail",
					totalCalls: 120,
					successCalls: 118,
					failedCalls: 2,
					successRate: 98.3,
					avgDurationMs: 45,
				},
			],
			topTools: [
				{
					toolName: "gmail.list_messages",
					namespace: "gmail",
					totalCalls: 80,
					successCalls: 79,
					failedCalls: 1,
					successRate: 98.8,
					avgDurationMs: 40,
					p50DurationMs: 38,
				},
			],
			execSummary: {
				totalExecs: 30,
				successExecs: 28,
				failedExecs: 2,
				successRate: 93.3,
				avgDurationMs: 1200,
				avgToolCount: 4.0,
				avgNamespaceCount: 1.5,
			},
		};
		mocks.queryCodemodeAnalyticsSummary.mockResolvedValue(summary);
		const client = createClient(createContext());

		const result = await client.getCodemodeAnalyticsSummary({
			from: FROM,
			to: TO,
		});

		expect(mocks.queryCodemodeAnalyticsSummary).toHaveBeenCalledWith(
			expect.objectContaining({ ENVIRONMENT: "test" }),
			FROM,
			TO,
			expect.objectContaining({ organizationId: ORG_ID }),
		);
		expect(result).toEqual(summary);
	});

	it("validates appId access and passes it through to the AE query", async () => {
		mocks.hasCodemodeAEConfig.mockReturnValue(true);
		mocks.queryCodemodeAnalyticsSummary.mockResolvedValue({
			byNamespace: [],
			topTools: [],
			execSummary: {
				totalExecs: 0,
				successExecs: 0,
				failedExecs: 0,
				successRate: 0,
				avgDurationMs: 0,
				avgToolCount: 0,
				avgNamespaceCount: 0,
			},
		});
		const client = createClient(createContext());

		await client.getCodemodeAnalyticsSummary({
			from: FROM,
			to: TO,
			appId: APP_ID,
		});

		expect(mocks.getOrganizationIdForApp).toHaveBeenCalledWith(
			expect.anything(),
			APP_ID,
		);
		expect(mocks.queryCodemodeAnalyticsSummary).toHaveBeenCalledWith(
			expect.anything(),
			FROM,
			TO,
			expect.objectContaining({ appId: APP_ID }),
		);
	});

	it("rejects cross-org appId reads", async () => {
		mocks.hasCodemodeAEConfig.mockReturnValue(true);
		mocks.getOrganizationIdForApp.mockResolvedValue(
			"bff22222-2222-4222-8222-222222222222",
		);
		const client = createClient(createContext());

		await expect(
			client.getCodemodeAnalyticsSummary({
				from: FROM,
				to: TO,
				appId: APP_ID,
			}),
		).rejects.toThrow("You do not have access to this app");
		expect(mocks.queryCodemodeAnalyticsSummary).not.toHaveBeenCalled();
	});
});

describe("external-agent validation SLO", () => {
	const FROM = "2026-08-21T00:00:00.000Z";
	const TO = "2026-08-21T23:59:59.000Z";

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.hasAEConfig.mockReturnValue(true);
	});

	it("queries Analytics Engine with only the caller organization", async () => {
		const expected = {
			from: FROM,
			to: TO,
			status: "healthy" as const,
			configured: true,
			hasData: true,
			latestValidationAt: "2026-08-21T23:58:00.000Z",
			freshnessLagMs: 119_000,
			totalValidations: 5,
			successfulValidations: 4,
			inactiveValidations: 1,
			unavailableValidations: 0,
			availabilityPercent: 100,
			avgLatencyMs: 201,
		};
		mocks.getExternalAgentValidationSloFromAE.mockResolvedValue(expected);
		const context = createContext();

		await expect(
			createClient(context).getExternalAgentValidationSlo({
				from: FROM,
				to: TO,
			}),
		).resolves.toEqual(expected);
		expect(mocks.getExternalAgentValidationSloFromAE).toHaveBeenCalledWith(
			context.env,
			ORG_ID,
			FROM,
			TO,
		);
	});

	it("distinguishes an unavailable query from a valid empty window", async () => {
		mocks.getExternalAgentValidationSloFromAE.mockRejectedValue(
			new Error("provider detail must not escape"),
		);
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(
			createClient(createContext()).getExternalAgentValidationSlo({
				from: FROM,
				to: TO,
			}),
		).resolves.toEqual({
			from: FROM,
			to: TO,
			status: "query_unavailable",
			configured: true,
			hasData: false,
			latestValidationAt: null,
			freshnessLagMs: null,
			totalValidations: 0,
			successfulValidations: 0,
			inactiveValidations: 0,
			unavailableValidations: 0,
			availabilityPercent: 0,
			avgLatencyMs: 0,
		});
		consoleSpy.mockRestore();
	});

	it("rejects authenticated callers without organization scope", async () => {
		const context = createContext();
		context.organizationId = undefined;

		await expect(
			createClient(context).getExternalAgentValidationSlo({
				from: FROM,
				to: TO,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.getExternalAgentValidationSloFromAE).not.toHaveBeenCalled();
	});
});

describe("widget lifecycle telemetry", () => {
	it("projects signed provider activity into tenant and user summaries", async () => {
		mocks.listEmbeddedProviderActivity.mockResolvedValue([
			{
				id: "event-2",
				installationId: "33333333-3333-4333-8333-333333333333",
				externalTenantId: "1",
				hostUserId: "6190",
				hostUserLabel: null,
				hostRole: null,
				sessionId: "embed:two",
				eventType: "attention_still_open",
				createdAt: "2026-09-01 12:01:00",
			},
			{
				id: "event-1",
				installationId: "33333333-3333-4333-8333-333333333333",
				externalTenantId: "1",
				hostUserId: "6190",
				hostUserLabel: "Owner",
				hostRole: "owner",
				sessionId: "embed:one",
				eventType: "embedded_session_started",
				createdAt: "2026-09-01 12:00:00",
			},
		]);
		const result = await createClient(
			createContext(),
		).getEmbeddedProviderActivity({
			from: "2026-08-01T00:00:00.000Z",
			to: "2026-09-01T23:59:59.000Z",
			limit: 50,
		});
		expect(result).toMatchObject({
			tenants: [{ externalTenantId: "1", activeUsers: 1, sessions: 2 }],
			users: [
				{
					hostUserId: "6190",
					hostUserLabel: "Owner",
					hostRole: "owner",
					sessions: 2,
					events: 2,
				},
			],
		});
		expect(result.recent).toContainEqual(
			expect.objectContaining({ eventType: "attention_still_open" }),
		);
		expect(mocks.listEmbeddedProviderActivity).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ providerOrganizationId: ORG_ID }),
		);
	});

	it("stamps the authenticated organization and writes only bounded fields", async () => {
		const writeDataPoint = vi.fn();
		const context = createContext();
		context.env = {
			...context.env,
			GIT_SHA: "deadbeef",
			WIDGET_ANALYTICS: { writeDataPoint },
		} as unknown as CloudflareEnv;

		await expect(
			createClient(context).trackWidgetLifecycle({
				events: [
					{
						event: "performance",
						phase: "session",
						outcome: "failed",
						durationMs: 321,
					},
				],
			}),
		).resolves.toEqual({ accepted: 1 });
		expect(writeDataPoint).toHaveBeenCalledWith({
			blobs: [
				"performance",
				"session",
				"failed",
				ORG_ID,
				"deadbeef",
				"",
				"",
				"",
			],
			doubles: [321],
			indexes: [ORG_ID],
		});
	});

	it("records content-free native turn milestones", async () => {
		const writeDataPoint = vi.fn();
		const context = createContext();
		context.env = {
			...context.env,
			GIT_SHA: "deadbeef",
			WIDGET_ANALYTICS: { writeDataPoint },
		} as unknown as CloudflareEnv;

		await expect(
			createClient(context).trackWidgetLifecycle({
				events: [
					{
						event: "client_turn_milestone",
						eventId: "aff11111-1111-4111-8111-111111111111",
						surface: "native_os",
						milestone: "first_text",
						conversationId: "conversation-1",
						runId: "run-0001",
						traceId: "run-0001",
						durationMs: 420,
					},
				],
			}),
		).resolves.toEqual({ accepted: 1 });
		expect(writeDataPoint).toHaveBeenCalledWith({
			blobs: [
				"client_turn_milestone",
				"",
				"",
				ORG_ID,
				"deadbeef",
				"",
				"native_os",
				"first_text",
			],
			doubles: [420],
			indexes: [ORG_ID],
		});
	});

	it("rejects transcript-shaped lifecycle payloads", async () => {
		await expect(
			createClient(createContext()).trackWidgetLifecycle({
				events: [
					{
						event: "ready",
						transcript: "must never cross this boundary",
					} as never,
				],
			}),
		).rejects.toBeDefined();
	});
});

describe("verified provider lifecycle collection", () => {
	const installationId = "33333333-3333-4333-8333-333333333333";
	function fixture() {
		const context = createContext();
		context.user = undefined;
		context.authType = undefined;
		context.headers = new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Org-Id": ORG_ID,
			"X-Tedix-Tedi-Id": APP_ID,
		});
		const writeDataPoint = vi.fn();
		context.env = {
			...context.env,
			WIDGET_ANALYTICS: { writeDataPoint },
		} as unknown as CloudflareEnv;
		mocks.resolveActiveProviderInstallationForOutcome.mockResolvedValue({
			id: installationId,
			providerOrganizationId: "provider",
			allowedOrigin: "https://host.example",
		});
		mocks.getOrganizationById.mockResolvedValue({
			metadata: { tediWidget: { analyticsEnabled: true } },
		});
		const input = {
			installationId,
			providerAppId: APP_ID,
			externalTenantId: "8042",
			allowedOrigin: "https://host.example",
			events: [
				{
					eventId: crypto.randomUUID(),
					milestone: "submitted" as const,
					durationMs: 12,
				},
			],
		};
		return { client: createClient(context), context, writeDataPoint, input };
	}
	it("maps canonical counters and stamps provider, installation and origin from authority", async () => {
		const f = fixture();
		const events = [
			{ milestone: "submitted", durationMs: 0 },
			{ milestone: "first_text", durationMs: 120 },
			{ milestone: "terminal_received", durationMs: 200, outcome: "succeeded" },
			{ milestone: "rendered", durationMs: 210, outcome: "succeeded" },
			{ milestone: "failed", durationMs: 100, outcome: "cancelled" },
			{ milestone: "failed", durationMs: 100, outcome: "failed" },
			{ milestone: "ready", durationMs: 30 },
			{ milestone: "session", durationMs: 50 },
		].map((e) => ({ ...e, eventId: crypto.randomUUID() }));
		await f.client.trackEmbeddedWidgetLifecycle({
			...f.input,
			events: events as typeof f.input.events,
		});
		expect(f.writeDataPoint.mock.calls.map(([p]) => p.blobs[0])).toEqual([
			"message_submitted",
			"first_token",
			"client_turn_milestone",
			"answer_completed",
			"answer_cancelled",
			"answer_failed",
			"performance",
			"performance",
		]);
		for (const [point] of f.writeDataPoint.mock.calls) {
			expect(point.indexes).toEqual(["provider"]);
			expect(point.blobs.slice(8)).toEqual([
				installationId,
				"https://host.example",
			]);
			expect(point.blobs).not.toContain(ORG_ID);
		}
		expect(
			mocks.resolveActiveProviderInstallationForOutcome,
		).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				customerOrganizationId: ORG_ID,
				primaryTediId: APP_ID,
				installationId,
				allowedOrigin: "https://host.example",
			}),
		);
	});
	it("checks current opt-in for every batch and rejects foreign authority", async () => {
		const f = fixture();
		mocks.getOrganizationById.mockResolvedValue({
			metadata: { tediWidget: { analyticsEnabled: false } },
		});
		await expect(
			f.client.trackEmbeddedWidgetLifecycle(f.input),
		).resolves.toEqual({ accepted: 0 });
		expect(f.writeDataPoint).not.toHaveBeenCalled();
		mocks.resolveActiveProviderInstallationForOutcome.mockResolvedValue(
			undefined,
		);
		await expect(
			f.client.trackEmbeddedWidgetLifecycle(f.input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("rejects a user attempting to submit signed installation measurements", async () => {
		const f = fixture();
		await expect(
			createClient(createContext()).trackEmbeddedWidgetLifecycle(f.input),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
});
