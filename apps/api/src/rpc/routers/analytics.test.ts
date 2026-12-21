import { createRouterClient } from "@orpc/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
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
	getTediByIdForOrganization: vi.fn(),
	listTediObservabilityRows: vi.fn(),
	listSkillRetrievalUtility: vi.fn(),
	insertAuditEvent: vi.fn(),
	getToolCallPayloadsFromR2: vi.fn(),
}));

vi.mock("@tedix/db/queries/organizations/records", () => ({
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
	getTediByIdForOrganization: mocks.getTediByIdForOrganization,
}));

vi.mock("@tedix/db/queries/tedi-observability", () => ({
	listTediObservabilityRows: mocks.listTediObservabilityRows,
}));

vi.mock("@tedix/db/queries/skill-retrieval-utility", () => ({
	listSkillRetrievalUtility: mocks.listSkillRetrievalUtility,
}));

vi.mock("@tedix/db/queries/audit/write", () => ({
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
const OTHER_ORG_ID = "bff22222-2222-4222-8222-222222222222";
const TEDI_ID = "55555555-5555-4555-8555-555555555555";
const INSTALLATION_ID = "33333333-3333-4333-8333-333333333333";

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

function serviceContext(headers: Record<string, string> = {}): BaseContext {
	return {
		...createContext(),
		user: undefined,
		authType: undefined,
		headers: new Headers({ "X-Service-Binding": "true", ...headers }),
	};
}

function embeddedContext(): BaseContext {
	return serviceContext({
		"X-Tedix-Org-Id": ORG_ID,
		"X-Tedix-Tedi-Id": TEDI_ID,
	});
}

beforeEach(() => {
	vi.resetAllMocks();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("widget and app analytics", () => {
	it("rejects widget events when the app has no organization", async () => {
		mocks.getOrganizationIdsForApps.mockResolvedValue(new Map());

		await expect(
			createClient(serviceContext()).trackWidgetEvents({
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

	it("rejects cross-org app freshness reads before querying audit data", async () => {
		mocks.getOrganizationIdForApp.mockResolvedValue(OTHER_ORG_ID);
		const dbAll = vi.fn();

		await expect(
			createClient(createContext(dbAll)).getAppFreshness({ appId: APP_ID }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(dbAll).not.toHaveBeenCalled();
	});

	it("fails instead of returning zeros when Analytics Engine rejects a query", async () => {
		mocks.getOrganizationIdForApp.mockResolvedValue(ORG_ID);
		mocks.hasAEConfig.mockReturnValue(true);
		vi.stubGlobal(
			"fetch",
			async () => new Response("Too many requests", { status: 429 }),
		);
		vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(
			createClient(createContext()).getMetrics({
				appId: APP_ID,
				from: "2026-12-13T00:00:00.000Z",
				to: "2026-12-14T00:00:00.000Z",
			}),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});
});

describe("embedded attention", () => {
	const attentionRef = "attn_0123456789abcdef0123456789abcdef";
	const actor = {
		installationId: INSTALLATION_ID,
		providerAppId: APP_ID,
		hostOrganizationId: "1",
		hostUserId: "6190",
		origin: "https://staging.acme.example",
		sessionId: "embed:opaque",
	};
	const outcome = {
		...actor,
		id: "77777777-7777-4777-8777-777777777777",
		eventType: "open" as const,
		attentionRef,
	};

	it("records embedded attention only for matching signed installation authority", async () => {
		mocks.resolveActiveProviderInstallationForOutcome.mockResolvedValue({
			id: INSTALLATION_ID,
			providerAppId: APP_ID,
		});
		await createClient(embeddedContext()).trackEmbeddedAttentionOutcome(
			outcome,
		);
		expect(
			mocks.resolveActiveProviderInstallationForOutcome,
		).toHaveBeenCalledWith(expect.anything(), {
			installationId: INSTALLATION_ID,
			providerAppId: APP_ID,
			customerOrganizationId: ORG_ID,
			primaryTediId: TEDI_ID,
			externalTenantId: actor.hostOrganizationId,
			allowedOrigin: actor.origin,
		});
		expect(mocks.trackEmbeddedAttentionOutcome).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORG_ID,
				appId: APP_ID,
				eventType: "attention_open",
				widgetKey: attentionRef,
			}),
		);
	});

	it("rejects attention outcomes when installation authority does not match", async () => {
		await expect(
			createClient(embeddedContext()).trackEmbeddedAttentionOutcome({
				...outcome,
				hostOrganizationId: "8042",
			}),
		).rejects.toThrow(/does not match an active installation/);
		expect(mocks.trackEmbeddedAttentionOutcome).not.toHaveBeenCalled();
	});

	it("marks a current ref with this signed actor's prior review as still open", async () => {
		mocks.resolveActiveProviderInstallationForOutcome.mockResolvedValue({
			id: INSTALLATION_ID,
			providerAppId: APP_ID,
		});
		mocks.listEmbeddedAttentionReviews.mockResolvedValue([
			{
				attentionRef,
				reviewedAt: "2026-08-31 03:18:37",
			},
		]);
		await expect(
			createClient(embeddedContext()).correlateEmbeddedAttentionFollowUps({
				...actor,
				sourceGeneratedAt: "2026-08-31T04:00:00.000Z",
				attentionRefs: [attentionRef],
			}),
		).resolves.toEqual({
			items: [
				{
					attentionRef,
					state: "still_open",
					reviewedAt: "2026-08-31T03:18:37.000Z",
				},
			],
		});
		expect(mocks.listEmbeddedAttentionReviews).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORG_ID,
				installationId: INSTALLATION_ID,
				hostOrganizationId: actor.hostOrganizationId,
				hostUserId: actor.hostUserId,
			}),
		);
		expect(mocks.trackEmbeddedAttentionOutcomes).toHaveBeenCalledWith(
			expect.anything(),
			[
				expect.objectContaining({
					eventType: "attention_still_open",
					widgetKey: attentionRef,
				}),
			],
		);
	});
});

describe("tedi observability snapshot", () => {
	const input = {
		tediId: TEDI_ID,
		from: "2026-09-03T00:00:00.000Z",
		to: "2026-09-03T01:00:00.000Z",
		limit: 50,
	};

	beforeEach(() => {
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
		mocks.getTediByIdForOrganization.mockResolvedValue({
			id: TEDI_ID,
			organizationId: ORG_ID,
		});
		const result =
			await createClient(createContext()).getTediObservabilitySnapshot(input);

		expect(mocks.listTediObservabilityRows).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ organizationId: ORG_ID, tediId: TEDI_ID }),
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
		await expect(
			createClient(createContext()).getTediObservabilitySnapshot(input),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.getTediByIdForOrganization).toHaveBeenCalledWith(
			expect.anything(),
			TEDI_ID,
			ORG_ID,
		);
		expect(mocks.listTediObservabilityRows).not.toHaveBeenCalled();
		expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
	});

	it("allows an analytics-scoped tedi to read only its own snapshot", async () => {
		mocks.getOrganizationById.mockResolvedValue({ id: ORG_ID });
		const context = serviceContext({
			"X-Tedix-Org-Id": ORG_ID,
			"X-Tedix-Tedi-Id": TEDI_ID,
			"X-Tedix-Tedi-Scopes": "analytics:read",
		});
		context.organizationId = undefined;
		const tedi = { id: TEDI_ID, organizationId: ORG_ID };
		mocks.getTediByIdForOrganization.mockResolvedValue(tedi);
		mocks.getTediById.mockResolvedValue(tedi);
		const client = createClient(context);
		await expect(
			client.getTediObservabilitySnapshot(input),
		).resolves.toMatchObject({
			tediId: TEDI_ID,
		});
		await expect(
			client.getTediObservabilitySnapshot({
				...input,
				tediId: "66666666-6666-4666-8666-666666666666",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.listTediObservabilityRows).toHaveBeenCalledTimes(1);
	});

	it("requires analytics read authority", async () => {
		const context = createContext();
		context.user = { ...context.user!, permissions: [] };
		await expect(
			createClient(context).getTediObservabilitySnapshot(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.getTediByIdForOrganization).not.toHaveBeenCalled();
	});

	it("rejects an unbounded time window", async () => {
		await expect(
			createClient(createContext()).getTediObservabilitySnapshot({
				...input,
				from: "2026-09-01T00:00:00.000Z",
			}),
		).rejects.toThrow("no longer than 24 hours");
		expect(mocks.getTediByIdForOrganization).not.toHaveBeenCalled();
	});
});

describe("skill retrieval utility", () => {
	const input = {
		tediId: TEDI_ID,
		from: "2026-09-24T00:00:00.000Z",
		to: "2026-09-24T01:00:00.000Z",
		limit: 20,
	};

	it("counts unverified injections as unknown and audits the scoped read", async () => {
		mocks.getTediByIdForOrganization.mockResolvedValue({
			id: TEDI_ID,
			organizationId: ORG_ID,
		});
		mocks.listSkillRetrievalUtility.mockResolvedValue({
			rows: [
				{
					injectionEventId: `${TEDI_ID}:chat:turn-1:skill-retrieval:0`,
					turnRunId: `${TEDI_ID}:chat:turn-1`,
					conversationId: null,
					skillId: "88888888-8888-4888-8888-888888888888",
					injectedAt: "2026-09-24T00:30:00.000Z",
					status: "unknown",
					skillRunId: null,
				},
			],
			truncated: false,
		});
		const result =
			await createClient(createContext()).getSkillRetrievalUtility(input);
		expect(result.metrics).toEqual({
			injected: 1,
			verifiedSuccess: 0,
			verifiedFailure: 0,
			unknown: 1,
		});
		expect(mocks.listSkillRetrievalUtility).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ organizationId: ORG_ID, tediId: TEDI_ID }),
		);
		expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ action: "skill.retrieval_utility.read" }),
		);
	});

	it("rejects cross-tenant access before reading rows", async () => {
		await expect(
			createClient(createContext()).getSkillRetrievalUtility(input),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.getTediByIdForOrganization).toHaveBeenCalledWith(
			expect.anything(),
			TEDI_ID,
			ORG_ID,
		);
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

		expect(chain.client?.label).toBe("UDM5d1...YVEj");
		expect(chain.summary).toBe("tedi-1 via UDM5d1...YVEj");
	});
});

describe("activity review trace evidence", () => {
	const auditRow = {
		action: "mcp.tool.execute",
		actorId: "tedix-mcp",
		actorType: "service",
		timestamp: 1781113895,
		appId: null,
		resourceId: null,
		durationMs: null,
		errorCode: null,
		executionId: null,
		traceId: null,
		clientId: null,
	};

	function payloadClient(dbAll = vi.fn().mockResolvedValue([])) {
		const context = createContext(dbAll);
		context.env = {
			...context.env,
			R2_SQL_WAREHOUSE: "warehouse",
			CF_ACCOUNT_ID: "account",
			CF_R2_SQL_TOKEN: "token",
		} as CloudflareEnv;
		return createClient(context);
	}

	it("forbids recent activity when the caller has no organization", async () => {
		const context = createContext();
		delete context.organizationId;

		await expect(
			createClient(context).getRecentActivity({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("summarizes denied MCP security episodes even when another audit timestamp is invalid", async () => {
		const dbAll = vi
			.fn()
			.mockResolvedValueOnce([
				{ ...auditRow, timestamp: "garbage" },
				{
					...auditRow,
					action: "mcp.access.denied",
					resourceId: "run_tedi_turn",
					errorCode: "insufficient_scope",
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

		expect(result.groups).toMatchObject([
			{
				title: "Tedix MCP was denied Run Tedi Turn",
				securityPosture: {
					disposition: "denied",
					executedEvents: 0,
					deniedEvents: 1,
					denialReasons: ["insufficient_scope"],
					mcpMethods: ["tools/call"],
					riskTiers: ["external_side_effect"],
				},
			},
		]);
		expect(result.coverage.securityPosture).toMatchObject({
			deniedGroups: 1,
			executedEvents: 0,
			deniedEvents: 1,
			denialReasons: ["insufficient_scope"],
		});
	});

	it("returns trace events when the R2 payload join fails", async () => {
		const dbAll = vi.fn().mockResolvedValue([
			{
				...auditRow,
				resourceId: "get_info",
				durationMs: 8,
				executionId: "exec-info",
				traceId: "trace-payload-fail",
				clientId: "tedix-os",
				subjectUserId: null,
				agentTediId: null,
				oauthClientId: null,
				delegationMode: "direct",
			},
		]);
		mocks.getToolCallPayloadsFromR2.mockRejectedValue(
			new Error("R2 SQL query failed: column not found"),
		);
		const result = await payloadClient(dbAll).getTraceActivity({
			traceId: "trace-payload-fail",
		});

		expect(result.payloads).toEqual([]);
		expect(result.payloadsConfigured).toBe(true);
		expect(result.events).toMatchObject([
			{ traceId: "trace-payload-fail", toolName: "get_info" },
		]);
	});

	it("reports payloads as not configured when the R2 SQL store is missing", async () => {
		mocks.getToolCallPayloadsFromR2.mockRejectedValue(
			new R2SqlQueryError("R2 SQL HTTP request failed", 404),
		);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const client = payloadClient();

		const trace = await client.getTraceActivity({ traceId: "trace-missing" });
		const payloads = await client.getToolCallPayloads({
			traceId: "trace-missing",
		});

		expect(trace.payloadsConfigured).toBe(false);
		expect(payloads).toEqual({ payloads: [], configured: false });
		expect(error).not.toHaveBeenCalled();
	});

	it("rejects a malformed payload id as a bad request, not a query failure", async () => {
		const original =
			await vi.importActual<typeof import("../../lib/r2-sql")>(
				"../../lib/r2-sql",
			);
		mocks.getToolCallPayloadsFromR2.mockImplementation(
			original.getToolCallPayloadsFromR2,
		);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const client = payloadClient();

		await expect(
			client.getToolCallPayloads({ traceId: "00-not a trace id" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const trace = await client.getTraceActivity({ traceId: "not a trace id" });

		expect(trace.payloads).toEqual([]);
		expect(error).not.toHaveBeenCalled();
	});
});

describe("codemode analytics summary", () => {
	const range = {
		from: "2026-06-01T00:00:00.000Z",
		to: "2026-06-25T23:59:59.000Z",
	};

	beforeEach(() => {
		mocks.hasCodemodeAEConfig.mockReturnValue(true);
	});

	it.each([
		{ scope: "organization", appId: undefined },
		{ scope: "organization and app", appId: APP_ID },
	])("scopes the AE query to $scope", async ({ appId }) => {
		mocks.getOrganizationIdForApp.mockResolvedValue(ORG_ID);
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
		await createClient(createContext()).getCodemodeAnalyticsSummary({
			...range,
			appId,
		});

		expect(mocks.queryCodemodeAnalyticsSummary).toHaveBeenCalledWith(
			expect.anything(),
			range.from,
			range.to,
			expect.objectContaining({ organizationId: ORG_ID, appId }),
		);
	});

	it("rejects cross-org appId reads", async () => {
		mocks.getOrganizationIdForApp.mockResolvedValue(OTHER_ORG_ID);
		await expect(
			createClient(createContext()).getCodemodeAnalyticsSummary({
				...range,
				appId: APP_ID,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.queryCodemodeAnalyticsSummary).not.toHaveBeenCalled();
	});
});

describe("external-agent validation SLO", () => {
	const range = {
		from: "2026-08-21T00:00:00.000Z",
		to: "2026-08-21T23:59:59.000Z",
	};

	beforeEach(() => {
		mocks.hasAEConfig.mockReturnValue(true);
	});

	it("reports a failed organization-scoped query as unavailable", async () => {
		mocks.getExternalAgentValidationSloFromAE.mockRejectedValue(
			new Error("query failed"),
		);
		vi.spyOn(console, "error").mockImplementation(() => {});
		const context = createContext();

		await expect(
			createClient(context).getExternalAgentValidationSlo(range),
		).resolves.toMatchObject({
			status: "query_unavailable",
			configured: true,
			hasData: false,
		});
		expect(mocks.getExternalAgentValidationSloFromAE).toHaveBeenCalledWith(
			context.env,
			ORG_ID,
			range.from,
			range.to,
		);
	});

	it("rejects authenticated callers without organization scope", async () => {
		const context = createContext();
		context.organizationId = undefined;

		await expect(
			createClient(context).getExternalAgentValidationSlo(range),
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

	it("records native turn milestones under the authenticated organization without conversation identifiers", async () => {
		const writeDataPoint = vi.fn();
		const context = createContext();
		context.env = {
			...context.env,
			GIT_SHA: "deadbeef",
			WIDGET_ANALYTICS: { writeDataPoint },
		} as unknown as CloudflareEnv;

		await createClient(context).trackWidgetLifecycle({
			events: [
				{
					event: "client_turn_milestone",
					eventId: crypto.randomUUID(),
					surface: "native_os",
					milestone: "first_text",
					conversationId: "conversation-1",
					runId: "run-0001",
					traceId: "trace-0001",
					durationMs: 420,
				},
			],
		});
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
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("verified provider lifecycle collection", () => {
	const input = {
		installationId: INSTALLATION_ID,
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

	function providerClient() {
		const context = embeddedContext();
		const writeDataPoint = vi.fn();
		context.env = {
			...context.env,
			WIDGET_ANALYTICS: { writeDataPoint },
		} as unknown as CloudflareEnv;
		mocks.resolveActiveProviderInstallationForOutcome.mockResolvedValue({
			id: INSTALLATION_ID,
			providerOrganizationId: OTHER_ORG_ID,
			allowedOrigin: input.allowedOrigin,
		});
		return { client: createClient(context), writeDataPoint };
	}

	it("counts rendered answers separately from terminal receipts and distinguishes cancellation from failure", async () => {
		const { client, writeDataPoint } = providerClient();
		mocks.getOrganizationById.mockResolvedValue({
			metadata: { tediWidget: { analyticsEnabled: true } },
		});
		const events = [
			{ milestone: "terminal_received", durationMs: 200, outcome: "succeeded" },
			{ milestone: "rendered", durationMs: 210, outcome: "succeeded" },
			{ milestone: "failed", durationMs: 100, outcome: "cancelled" },
			{ milestone: "failed", durationMs: 100, outcome: "failed" },
		] as const;
		await client.trackEmbeddedWidgetLifecycle({
			...input,
			events: events.map((event) => ({
				...event,
				eventId: crypto.randomUUID(),
			})),
		});
		expect(writeDataPoint.mock.calls.map(([point]) => point.blobs[0])).toEqual([
			"client_turn_milestone",
			"answer_completed",
			"answer_cancelled",
			"answer_failed",
		]);
		for (const [point] of writeDataPoint.mock.calls) {
			expect(point.indexes).toEqual([OTHER_ORG_ID]);
			expect(point.blobs.slice(8)).toEqual([
				INSTALLATION_ID,
				input.allowedOrigin,
			]);
			expect(point.blobs).not.toContain(ORG_ID);
		}
		expect(
			mocks.resolveActiveProviderInstallationForOutcome,
		).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				customerOrganizationId: ORG_ID,
				primaryTediId: TEDI_ID,
				installationId: INSTALLATION_ID,
				allowedOrigin: input.allowedOrigin,
			}),
		);
	});

	it("skips writes without provider opt-in and rejects unmatched authority", async () => {
		const { client, writeDataPoint } = providerClient();
		mocks.getOrganizationById.mockResolvedValue({
			metadata: { tediWidget: { analyticsEnabled: false } },
		});
		await expect(client.trackEmbeddedWidgetLifecycle(input)).resolves.toEqual({
			accepted: 0,
		});
		mocks.resolveActiveProviderInstallationForOutcome.mockResolvedValue(
			undefined,
		);
		await expect(
			client.trackEmbeddedWidgetLifecycle(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(writeDataPoint).not.toHaveBeenCalled();
	});

	it("rejects a user attempting to submit signed installation measurements", async () => {
		await expect(
			createClient(createContext()).trackEmbeddedWidgetLifecycle(input),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(
			mocks.resolveActiveProviderInstallationForOutcome,
		).not.toHaveBeenCalled();
	});
});
