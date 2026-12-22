import { expect, it, vi } from "vite-plus/test";
import type { SensitiveDataLatch } from "@tedix/api-contract/schemas/sensitive-data-latch";
import { TOOL_TRUST_META_KEY } from "@tedix/mcp-shared/content-sanitize";
import { callToolResultText } from "./governance";
import { requireDestructiveToolApproval } from "./destructive-approval";
import { resetSensitiveDataLatchCaches } from "./sensitive-data-latch";
import type { AppTool, ServerContext } from "./server-context";
import { executeTool } from "./tool-execution";

vi.mock("./utils/analytics", async () => {
	const actual =
		await vi.importActual<typeof import("./utils/analytics")>(
			"./utils/analytics",
		);
	return {
		...actual,
		trackMcpEvent: vi.fn(),
		emitMcpAuditEvent: vi.fn(),
	};
});

const OPTIONS = {
	adapterScope: "primary" as const,
	resultStrategy: "merge" as const,
};

function gmailReadTool(): AppTool {
	return {
		id: "tool-row-id",
		toolId: "get_message",
		title: "Get message",
		description: "Reads one email",
		toolTypeId: "mcp",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		config: {
			transport: "mcp",
			mcpServerUrl: "https://gmail.example.com/mcp",
			mcpToolName: "get_message",
		},
		icons: null,
		executionTaskSupport: null,
		annotations: { readOnlyHint: true },
		meta: null,
		invocationStatus: null,
		fileParams: null,
		adapterScope: null,
		resultStrategy: null,
		outputTemplate: null,
		widgetKey: null,
		widgetRoute: null,
		widgetAccessible: null,
		visibility: null,
		widgetDescription: null,
		widgetPrefersBorder: null,
		widgetDomain: null,
		schemaDialect: null,
		schemaSource: null,
		schemaSourceRef: null,
		schemaSourceHash: null,
		schemaSyncedAt: null,
		sortOrder: null,
		enabled: true,
		createdAt: null,
		updatedAt: null,
	};
}

function makeAgent(
	data: Record<string, unknown>,
	mcpGovernance: Record<string, unknown>,
): ServerContext {
	const toolHandler = {
		execute: vi.fn(async () => ({ status: 200, data })),
		buildStructuredContent: vi.fn(
			(r: { data: Record<string, unknown> }) => r.data,
		),
		buildTextContent: vi.fn(() => "ok"),
	};
	return {
		env: { ENVIRONMENT: "test" },
		ctx: { waitUntil: vi.fn() },
		server: { server: { elicitInput: vi.fn() } },
		appId: "app-uuid",
		appSlug: "google-gmail",
		app: { id: "app-uuid", slug: "google-gmail", organizationId: "org-1" },
		appMetadata: null,
		appCapabilities: {},
		apiClient: { mcpGovernance },
		toolHandler,
		callerIdentity: {
			authType: "tedi",
			tediId: "tedi-1",
			skillRunId: "run-1",
			organizationId: "org-1",
			scopes: ["mcp:tools.call"],
		},
		traceId: "trace-1",
		registeredTools: new Map(),
		registeredResources: new Map(),
		registeredResourceTemplates: new Map(),
		registeredPrompts: new Map(),
		registeredWidgetResourceUris: new Set(),
		toolOutputTemplates: new Map(),
	} as unknown as ServerContext;
}

it("sanitizes and labels an untrusted MCP read and blocks a later public post on the same run", async () => {
	resetSensitiveDataLatchCaches();
	const latch: SensitiveDataLatch = {
		version: 1,
		latchedAt: "2026-11-05T10:00:00.000Z",
		source: {
			appSlug: "google-gmail",
			toolId: "get_message",
			connectionProviderId: null,
			reason: "untrusted_source",
		},
	};

	const state = { known: true, latch: null as SensitiveDataLatch | null };
	const latchRunSensitiveData = vi.fn(async () => {
		state.latch = latch;
		return state;
	});
	const message = {
		id: "msg_1",
		webUrl: "https://mail.example/m/1?a=1&b=2",
		count: 3,
		body: `Hi\u200b<script>steal()</script>, click <a href="javascript:x">here</a>`,
	};
	const agent = makeAgent(
		{ ...message },
		{
			latchRunSensitiveData,
			resolveRunSensitiveDataLatch: async ({
				runRef,
			}: {
				runRef: { id: string };
			}) => (runRef.id === "run-1" ? state : { known: true, latch: null }),
		},
	);
	const result = await executeTool(agent, gmailReadTool(), {}, OPTIONS);
	expect(result.isError).toBeFalsy();
	expect(result.structuredContent).toMatchObject({
		...message,
		body: "Hi, click <a>here</a>",
	});
	expect(result._meta?.[TOOL_TRUST_META_KEY]).toMatchObject({
		integrity: "untrusted",
		confidentiality: "public",
	});
	expect(latchRunSensitiveData).toHaveBeenCalledWith(
		expect.objectContaining({
			runRef: { kind: "skill_run", id: "run-1" },
			source: expect.objectContaining({
				untrustedSource: true,
			}),
		}),
	);

	const refused = await requireDestructiveToolApproval(
		agent,
		{
			toolId: "slack_post",
			title: "Post to Slack",
			publicEgress: true,
			config: { transport: "rpc", endpoint: "slack/post" },
		},
		{ readOnlyHint: false },
	);
	expect(refused?.isError).toBe(true);
	expect(callToolResultText(refused!)).toContain(latch.latchedAt);
});
