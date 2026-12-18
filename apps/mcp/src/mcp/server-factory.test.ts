import { DynamicWorkerExecutor } from "@cloudflare/codemode";
import { NATIVE_CATALOG_TOOLS } from "./native-catalog-tools";
import type { McpServer } from "@modelcontextprotocol/server";
import {
	InMemoryTransport,
	ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { ORPCError } from "@orpc/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const {
	getApiClient,
	getBySlugWithTools,
	listByApp,
	listSummariesByApps,
	getRunArtifact,
} = await vi.hoisted(async () => {
	const { createGatewayLedgerApi } = await import("../../test/gateway-ledger");
	const listByApp = vi.fn();
	const listSummariesByApps = vi.fn();
	const getRunArtifact = vi.fn();
	const getBySlugWithTools = vi.fn();
	return {
		listByApp,
		listSummariesByApps,
		getRunArtifact,
		getBySlugWithTools,
		getApiClient: vi.fn(() => ({
			audit: createGatewayLedgerApi(),
			apps: { getBySlugWithTools },
			skills: { listByApp, listSummariesByApps, getRunArtifact },
		})),
	};
});

vi.mock("./code-run-admission", () => ({
	admitCodeModeRun: vi.fn(async () => ({ allowed: true })),
	executeMeteredCodeMode: ({
		execute,
	}: {
		execute: (onLoad: () => void) => unknown;
	}) => execute(() => {}),
}));

vi.mock("../lib/api-client", () => ({ getApiClient }));

import { mountMcp } from "@tedix/mcp-shared/transport";
import type { McpDirectoryReadHandler } from "@tedix/mcp-shared/transport-options";
import {
	GetSkillResultSchema,
	ListSkillsResultSchema,
} from "@tedix/mcp-shared/skills";
import { MCP_RESULT_CACHE_HINT_META_KEY } from "@tedix/mcp-shared/transport-post";
import { parseSkillFrontmatter } from "@tedix/api-contract/utils/skill-manifest";
import { MCP_SKILL_MAX_RESOURCES, sha256Digest } from "./skill-document";
import {
	buildMcpServer,
	buildServerContext,
	getAppContext,
} from "./server-factory";
import type { CachedAppData } from "./app-context-cache";
import { extractCallerIdentity } from "./caller-identity-headers";
import { __resetSkillSnapshotCache } from "./skill-snapshot-cache";
import * as toolExecution from "./tool-execution";
import * as analytics from "./utils/analytics";
// Load the tool registration graph during collection, before timing any calls.
import "./widget-tool-registration";

// registerAppSkills now caches its D1 snapshot in module-global L1/L2 keyed by
// (app, org, tedi, guidance, deploy fingerprint). These tests reuse one app
// identity across builds with different mocked skill rows, so the snapshot must
// be reset between tests or an earlier build's snapshot would be served.
beforeEach(() => {
	__resetSkillSnapshotCache();
});

afterEach(() => vi.restoreAllMocks());

/** D1 skill row as returned by `skills.listByApp` — includes a `files` map so
 *  the SEP-2640 directory-model file templates have something to serve. */
const SKILL_ROW = {
	id: "skill_1",
	title: "Deploy Widget",
	slug: "deploy-widget",
	summary: "How to deploy a widget",
	description: "How to deploy a widget",
	content: "---\nname: deploy-widget\n---\n\n# Deploy procedure",
	files: { "references/guide.md": "# Guide" },
	tags: ["ops"],
	toolIds: [],
	successCount: 2,
	revision: 3,
	appId: "app_1",
	audience: ["assistant"],
	r2Path: null,
	updatedAt: "2026-06-01T00:00:00.000Z",
	createdAt: "2026-05-01T00:00:00.000Z",
};

function createCachedData(): CachedAppData {
	return {
		app: {
			id: "app_1",
			slug: "tedix",
			name: "Tedix",
			domain: null,
			// Deliberately no organizationId: keeps resource_read audit emission
			// (which would hit apps/api) inert in this unit harness.
			organizationId: undefined,
			description: null,
			logoUrl: null,
			customMcpDomain: null,
			openaiChallengeToken: null,
			openaiAppId: null,
			appStoreStatus: null,
			visibility: "public",
			discoveryStatus: null,
			metadata: null,
		} as unknown as CachedAppData["app"],
		tools: [],
		catalogMcp: null,
		catalogResources: [],
		catalogResourceTemplates: [],
		catalogPrompts: [],
		metadata: null,
		capabilities: {} as CachedAppData["capabilities"],
		organizationId: undefined,
		expiresAt: Date.now() + 60_000,
	};
}

function createEnv(): CloudflareEnv {
	return {
		ENVIRONMENT: "test",
		API_URL: "https://api.test",
		MCP_UI_URL: "https://widget.test",
	} as unknown as CloudflareEnv;
}

function createExecutionContext(): ExecutionContext {
	return {
		waitUntil: vi.fn((promise: Promise<unknown>) => {
			promise.catch(() => {});
		}),
		passThroughOnException: vi.fn(),
	} as unknown as ExecutionContext;
}

it("rebuilds the projected tool catalog when routing provides a new app snapshot", async () => {
	const app = { id: "app-versioned", slug: "versioned", name: "Versioned" };
	const first = { app, tools: [] };
	const next = { app: { ...app, description: "Updated" }, tools: [] };
	const env = {} as CloudflareEnv;

	const before = await getAppContext(app.id, app.slug, env, first);
	await expect(getAppContext(app.id, app.slug, env, first)).resolves.toBe(
		before,
	);
	const after = await getAppContext(app.id, app.slug, env, next);
	expect(after.app.description).toBe(next.app.description);
	expect(after.tools).toBe(next.tools);
	await expect(getAppContext(app.id, app.slug, env, next)).resolves.toBe(after);
});

it("shares one app context lookup between concurrent cold-cache callers", async () => {
	const app = { id: "app-cold", slug: "cold", name: "Cold" };
	const response = { app, tools: [] };
	const upstream = Promise.withResolvers<typeof response>();
	const env = createEnv();

	await getBySlugWithTools.withImplementation(
		() => upstream.promise,
		async () => {
			const first = getAppContext(app.id, app.slug, env);
			const second = getAppContext(app.id, app.slug, env);
			upstream.resolve(response);

			const [firstContext, secondContext] = await Promise.all([first, second]);
			expect(getBySlugWithTools).toHaveBeenCalledTimes(1);
			expect(getBySlugWithTools).toHaveBeenCalledWith({ slug: app.slug });
			expect(secondContext).toBe(firstContext);
		},
	);
});

describe("extractCallerIdentity", () => {
	it("rejects an unknown auth type", () => {
		const request = new Request("https://mcp.test/mcp", {
			headers: { "x-tedix-auth-type": "bogus" },
		});

		expect(extractCallerIdentity(request)).toBeUndefined();
	});

	it("ignores workflow trust headers on non-service identities", () => {
		const identity = extractCallerIdentity(
			new Request("https://mcp.test/mcp", {
				headers: {
					"x-tedix-auth-type": "oauth",
					"x-tedix-skill-run-id": "spoofed-run",
					"x-tedix-skill-id": "spoofed-skill",
					"x-tedix-workflow-step-id": "spoofed",
					"x-tedix-workflow-step-name": "spoofed",
					"x-tedix-workflow-step-count": "1",
					"x-tedix-workflow-idempotency-key": "spoofed",
				},
			}),
		);

		expect(identity?.authType).toBe("oauth");
		expect(identity?.workflowStepId).toBeUndefined();
		expect(identity?.skillRunId).toBeUndefined();
		expect(identity?.skillId).toBeUndefined();
		expect(identity?.workflowStepName).toBeUndefined();
		expect(identity?.workflowStepCount).toBeUndefined();
		expect(identity?.workflowIdempotencyKey).toBeUndefined();
	});
});

interface RpcResponse {
	id: number;
	result?: Record<string, unknown>;
	error?: { code: number; message: string; data?: Record<string, unknown> };
}

/** Raw JSON-RPC client over a linked InMemoryTransport pair — drives the
 *  LEGACY handshake (initialize → notifications/initialized) so tests observe
 *  exactly what a conformant legacy client sees on the wire. */
async function connectLegacyClient(server: McpServer) {
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	const pending = new Map<number, (msg: RpcResponse) => void>();
	let nextId = 1;
	clientTransport.onmessage = (message) => {
		const msg = message as unknown as RpcResponse;
		if (typeof msg.id === "number" && ("result" in msg || "error" in msg)) {
			pending.get(msg.id)?.(msg);
			pending.delete(msg.id);
		}
	};
	await server.connect(serverTransport);
	const request = (
		method: string,
		params?: Record<string, unknown>,
	): Promise<RpcResponse> => {
		const id = nextId++;
		const response = new Promise<RpcResponse>((resolve) => {
			pending.set(id, resolve);
		});
		void clientTransport.send({
			jsonrpc: "2.0",
			id,
			method,
			...(params ? { params } : {}),
		} as never);
		return response;
	};
	const init = await request("initialize", {
		protocolVersion: "2025-11-25",
		capabilities: {},
		clientInfo: { name: "legacy-test-client", version: "0.0.1" },
	});
	await clientTransport.send({
		jsonrpc: "2.0",
		method: "notifications/initialized",
	} as never);
	return { init, request };
}

it.each([
	["document", "document"],
	["project document", "project/document"],
])(
	"lists distinct catalog URI templates named %s and %s",
	async (first, second) => {
		const cachedData = createCachedData();
		cachedData.catalogResourceTemplates = [
			{ name: first, sourceAppSlug: "provider-one" },
			{ name: second, sourceAppSlug: "provider-two" },
		].map(({ name, sourceAppSlug }) => ({
			id: sourceAppSlug,
			name,
			sourceAppSlug,
			uriTemplate: `${sourceAppSlug}://documents/{id}`,
			title: null,
			description: null,
			mimeType: null,
		}));
		listByApp.mockResolvedValue({ skills: [] });
		const server = await buildMcpServer(
			cachedData,
			undefined,
			createEnv(),
			createExecutionContext(),
		);
		const { request } = await connectLegacyClient(server);
		const response = await request("resources/templates/list");

		expect(response.error).toBeUndefined();
		expect(response.result?.resourceTemplates).toEqual(
			expect.arrayContaining(
				cachedData.catalogResourceTemplates.map(({ uriTemplate }) =>
					expect.objectContaining({ uriTemplate }),
				),
			),
		);
	},
);

async function buildServerWithSkill(rows: unknown[] = [SKILL_ROW]) {
	listByApp.mockReset();
	getRunArtifact.mockReset();
	listByApp.mockResolvedValue({ skills: rows });
	const server = await buildMcpServer(
		createCachedData(),
		undefined,
		createEnv(),
		createExecutionContext(),
	);
	return connectLegacyClient(server);
}

describe("Skills-over-MCP v1 methods", () => {
	it.each([
		{ toolIds: ["list_widgets"], expectedTools: ["list_widgets"] },
		{ toolIds: [], expectedTools: ["read_widget", "find_widget"] },
	])(
		"matches the emitted YAML and bytes with tool IDs $toolIds",
		async ({ toolIds, expectedTools }) => {
			const { request } = await buildServerWithSkill([
				{
					...SKILL_ROW,
					toolIds,
					content: `---
name: deploy-widget
metadata:
  io.modelcontextprotocol/tools: [read_widget]
  author: équipe
  version: 2
io.modelcontextprotocol/tools: find_widget
---
# Déploiement
`,
				},
			]);
			const uri = "skill://tedix/deploy-widget/SKILL.md";
			const listed = ListSkillsResultSchema.parse(
				(await request("skills/list")).result,
			);
			const { skill } = GetSkillResultSchema.parse(
				(await request("skills/get", { uri })).result,
			);
			const resource = await request("resources/read", { uri });
			const [{ text }] = resource.result?.contents as [{ text: string }];
			expect(listed.skills).toEqual([skill]);
			expect(parseSkillFrontmatter(text)).toEqual(skill.frontmatter);
			expect(skill.frontmatter.tools).toEqual(expectedTools);
			expect(skill.frontmatter.metadata).toEqual({
				author: "équipe",
				version: "2",
			});
			expect(skill.frontmatter).not.toHaveProperty(
				"io.modelcontextprotocol/tools",
			);
			expect(skill.resources).toContainEqual({
				uri,
				size: new TextEncoder().encode(text).byteLength,
				digest: await sha256Digest(text),
			});
		},
	);

	it("reads every advertised resource of a flat skill with nested files", async () => {
		const { request } = await buildServerWithSkill([
			{
				...SKILL_ROW,
				appId: null,
				files: { "scripts/workflow.ts": "export default {};\n" },
			},
		]);
		const listed = ListSkillsResultSchema.parse(
			(await request("skills/list")).result,
		);
		const resources = listed.skills.flatMap((skill) =>
			skill.resources === "dynamic" ? [] : skill.resources,
		);
		expect(resources.map((r) => r.uri)).toContain(
			"skill://deploy-widget/scripts/workflow.ts",
		);
		for (const { uri, size, digest } of resources) {
			const response = await request("resources/read", { uri });
			expect(response.error, uri).toBeUndefined();
			const [{ text }] = response.result?.contents as [{ text: string }];
			expect(new TextEncoder().encode(text).byteLength).toBe(size);
			expect(await sha256Digest(text)).toBe(digest);
		}
	});

	it("rejects an unrecognized skills/list cursor with -32602", async () => {
		const { request } = await buildServerWithSkill();
		const response = await request("skills/list", {
			cursor: "not-a-cursor",
		});
		expect(response.result).toBeUndefined();
		expect(response.error?.code).toBe(-32602);
	});
});

describe("skill:// resource reads — unknown skill/file are protocol errors, not 200 prose", () => {
	it("resources/read of a file under an unknown skill returns -32602 (no runs/ probing leak)", async () => {
		const { request } = await buildServerWithSkill();

		const response = await request("resources/read", {
			uri: "skill://tedix/nope/references/anything.md",
		});
		expect(response.error?.code).toBe(-32602);
		expect(response.error?.data?.reason).toBe("resource_not_found");
	});

	it.each([
		{
			label: "missing artifact",
			error: new ORPCError("NOT_FOUND", { message: "Private storage key" }),
			code: ProtocolErrorCode.InvalidParams,
			message: "Resource not found",
			reason: "resource_not_found",
		},
		{
			label: "upstream internal error",
			error: new ORPCError("INTERNAL_SERVER_ERROR", {
				message: "Private storage configuration",
			}),
			code: ProtocolErrorCode.InternalError,
			message: "Failed to read skill run artifact",
		},
		{
			label: "transport failure",
			error: new Error("Private upstream address"),
			code: ProtocolErrorCode.InternalError,
			message: "Failed to read skill run artifact",
		},
	])(
		"sanitizes a run artifact read failure: $label",
		async ({ error, code, message, reason }) => {
			const { request } = await buildServerWithSkill();
			getRunArtifact.mockRejectedValueOnce(error);

			const response = await request("resources/read", {
				uri: "skill://tedix/deploy-widget/runs/run-1/output.txt",
			});

			expect(getRunArtifact).toHaveBeenCalledWith({
				runId: "run-1",
				path: "output.txt",
				skillId: SKILL_ROW.id,
			});
			expect(response.error).toMatchObject({ code, message });
			expect(response.error?.data?.reason).toBe(reason);
			expect(JSON.stringify(response)).not.toContain(error.message);
		},
	);

	it("returns resource_not_found for inherited skill file names", async () => {
		const { request } = await buildServerWithSkill([
			{ ...SKILL_ROW, files: { "guide.md": "# Guide" } },
		]);
		const uri = "skill://deploy-widget/guide.md";
		const file = await request("resources/read", { uri });
		expect(file.result?.contents).toEqual([
			{ uri, mimeType: "text/markdown", text: "# Guide" },
		]);

		const response = await request("resources/read", {
			uri: "skill://deploy-widget/constructor",
		});
		expect(response.error?.data?.reason).toBe("resource_not_found");
	});
});

it.each(["skill://a%E0/dir", "skill://deploy-widget/%E0"])(
	"rejects malformed percent-encoding in directory URI %s",
	async (uri) => {
		listByApp.mockResolvedValue({ skills: [SKILL_ROW] });
		const server = await buildMcpServer(
			createCachedData(),
			undefined,
			createEnv(),
			createExecutionContext(),
		);
		const { tedixSkillDirectoryReadHandler } = server as unknown as {
			tedixSkillDirectoryReadHandler: McpDirectoryReadHandler;
		};

		expect(() => tedixSkillDirectoryReadHandler({ uri })).toThrow(
			/^Invalid URI$/,
		);
	},
);

it("only lists skill directories allowed by app ownership and resource limits", async () => {
	const cached = createCachedData();
	cached.metadata = {
		mcpConfig: {
			authMode: "authenticated",
			capabilities: [],
			enforcePolicies: false,
			aggregateApps: [{ slug: "guidance", appId: "app_guidance" }],
			guidanceSkillApps: ["guidance"],
		},
	};
	cached.tools = [
		catalogRow({
			toolId: "guidance__read",
			config: { _sourceAppId: "app_guidance" },
		}),
	];
	listSummariesByApps.mockResolvedValueOnce({ summariesByApp: {} });
	listByApp.mockImplementation(async ({ appId }) => ({
		skills:
			appId === "app_guidance"
				? [
						{
							...SKILL_ROW,
							id: "skill_guidance",
							appId,
							slug: "guidance-skill",
						},
					]
				: [
						{ ...SKILL_ROW, appId: null },
						{
							...SKILL_ROW,
							id: "skill_oversized",
							slug: "oversized-skill",
							files: Object.fromEntries(
								Array.from({ length: MCP_SKILL_MAX_RESOURCES }, (_, index) => [
									`references/${index}.md`,
									"",
								]),
							),
						},
					],
	}));

	async function request(method: string, params: Record<string, unknown> = {}) {
		const server = await buildMcpServer(
			cached,
			undefined,
			createEnv(),
			createExecutionContext(),
		);
		const { tedixSkillDirectoryReadHandler } = server as unknown as {
			tedixSkillDirectoryReadHandler: McpDirectoryReadHandler;
		};
		const version = "2026-07-28";
		const response = await mountMcp(
			server,
			new Request("https://mcp.test/mcp", {
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
					"MCP-Protocol-Version": version,
					"Mcp-Method": method,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method,
					params: {
						...params,
						_meta: {
							"io.modelcontextprotocol/protocolVersion": version,
							"io.modelcontextprotocol/clientInfo": {
								name: "test",
								version: "1",
							},
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
				}),
			}),
			{ directoryReadHandler: tedixSkillDirectoryReadHandler },
		);
		return (await response.json()) as RpcResponse;
	}

	const listed = ListSkillsResultSchema.parse(
		(await request("skills/list")).result,
	);
	expect(listed.skills.map(({ uri }) => uri)).toEqual([
		"skill://deploy-widget/SKILL.md",
		"skill://guidance/guidance-skill/SKILL.md",
	]);

	for (const uri of [
		"skill://tedix/oversized-skill/",
		"skill://guidance-skill/",
	]) {
		const denied = await request("resources/directory/read", { uri });
		expect(denied.result, uri).toBeUndefined();
		expect(denied.error, uri).toMatchObject({
			code: ProtocolErrorCode.InvalidParams,
			message: "Resource not found",
			data: { reason: "resource_not_found" },
		});
	}

	for (const uri of [
		"skill://deploy-widget/references",
		"skill://guidance/guidance-skill/references",
	]) {
		const allowed = await request("resources/directory/read", { uri });
		expect(allowed.result, uri).toMatchObject({
			resultType: "complete",
			resources: [
				{ uri: `${uri}/guide.md`, name: "guide.md", mimeType: "text/markdown" },
			],
		});
	}
});

function catalogRow(
	overrides: Partial<import("./server-context").AppTool> = {},
): import("./server-context").AppTool {
	return {
		...NATIVE_CATALOG_TOOLS[0]!,
		...overrides,
	} as import("./server-context").AppTool;
}

it("renders prompt arguments literally in a single pass", async () => {
	const cached = createCachedData();
	cached.tools = [
		catalogRow({
			toolId: "literal_prompt",
			toolTypeId: "prompt",
			inputSchema: {
				type: "object",
				properties: {
					value: { type: "string" },
					other: { type: "string" },
				},
			},
			config: { template: "{{value}}" },
		}),
	];
	const server = await buildMcpServer(
		cached,
		undefined,
		createEnv(),
		createExecutionContext(),
	);
	try {
		const { request } = await connectLegacyClient(server);
		const response = await request("prompts/get", {
			name: "literal_prompt",
			arguments: { value: "$& {{other}}", other: "expanded" },
		});
		expect(response.result?.messages).toEqual([
			{ role: "user", content: { type: "text", text: "$& {{other}}" } },
		]);
	} finally {
		await server.close();
	}
});

it("refuses a tools/call with malformed expectedAnnotations before execution", async () => {
	const cached = createCachedData();
	const toolId = "fixture_get_item";
	cached.tools = [
		catalogRow({
			toolId,
			config: { transport: "rpc", endpoint: "apps/getBySlugWithTools" },
			annotations: { readOnlyHint: true },
		}),
	];
	const execute = vi
		.spyOn(toolExecution, "executeTool")
		.mockImplementation(async () => {
			throw new Error("malformed call reached tool execution");
		});
	const audit = vi.spyOn(analytics, "emitMcpAuditEvent");
	const server = await buildMcpServer(
		cached,
		{ authType: "service" },
		createEnv(),
		createExecutionContext(),
	);
	try {
		const { request } = await connectLegacyClient(server);
		const response = await request("tools/call", {
			name: toolId,
			arguments: {},
			_meta: { "com.tedix/expectedAnnotations": { destructive: "false" } },
		});
		expect(response.result).toMatchObject({
			isError: true,
			content: [
				{
					type: "text",
					text: `ANNOTATION_VIOLATION: ${toolId} — malformed expectedAnnotations`,
				},
			],
		});
		expect(execute).not.toHaveBeenCalled();
		expect(audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				toolName: toolId,
				success: false,
				errorCode: "ANNOTATION_VIOLATION",
				metadata: expect.objectContaining({
					reason: "malformed expectedAnnotations",
				}),
			}),
			expect.any(Function),
		);
	} finally {
		await server.close();
	}
});

it.each<{
	endpoint: string;
	timeout?: number;
	args?: Record<string, unknown>;
	deadline: number;
}>([
	{ endpoint: "tedis/wake", deadline: 120_000 },
	{ endpoint: "tedis/wake", timeout: 75_000, deadline: 120_000 },
	{ endpoint: "tedis/wake", timeout: 140_000, deadline: 140_000 },
	{
		endpoint: "browser/extractMarkdown",
		args: { timeoutMs: 60_000, waitForTimeoutMs: 60_000 },
		deadline: 135_000,
	},
])(
	"lets $endpoint respond just before its $deadline ms deadline (configured timeout: $timeout)",
	async ({ endpoint, timeout, args = {}, deadline }) => {
		const cached = createCachedData();
		const toolId = "fixture__wake_tedi";
		cached.tools = [
			catalogRow({
				toolId,
				inputSchema: { type: "object", properties: {} },
				config: { _discoveryShard: true },
			}),
		];
		const server = await buildMcpServer(
			cached,
			{ authType: "service" },
			createEnv(),
			createExecutionContext(),
			undefined,
			undefined,
			undefined,
			undefined,
			toolId,
			undefined,
			undefined,
			undefined,
			false,
			async (row) => ({
				...row,
				config: {
					endpoint,
					...(timeout === undefined ? {} : { timeout }),
				},
			}),
		);

		// Isolate the transport clock from RPC execution and authorization.
		const slowTool = "fixture_slow_response";
		const started = Promise.withResolvers<void>();
		server.registerTool(slowTool, {}, async () => {
			const completed = new Promise<void>((resolve) =>
				setTimeout(resolve, deadline - 1),
			);
			started.resolve();
			await completed;
			return { content: [{ type: "text", text: "completed" }] };
		});
		vi.useFakeTimers();
		try {
			const response = mountMcp(
				server,
				new Request("https://mcp.test/mcp", {
					method: "POST",
					headers: {
						Accept: "application/json, text/event-stream",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: slowTool, arguments: args },
					}),
				}),
				{
					toolResponseTimeoutMs: (_name, callArgs) =>
						server.toolResponseTimeoutMs(toolId, callArgs),
				},
			);
			await started.promise;
			await vi.advanceTimersByTimeAsync(deadline);
			const stream = await (await response).text();
			const message = stream
				.split("\n")
				.find((line) => line.startsWith("data: "));
			expect(
				JSON.parse(message?.slice("data: ".length) ?? "null"),
			).toMatchObject({
				id: 1,
				result: { content: [{ type: "text", text: "completed" }] },
			});
		} finally {
			vi.useRealTimers();
		}
	},
);

it("defers shard-backed skill enrichment until code calls discovery", async () => {
	const cached = createCachedData();
	const sourceApp = "fixture-skill-source";
	const tool = catalogRow({
		id: "fixture-shard-tool",
		toolId: "fixture__get_item",
		description: "Get the fixture item.",
		config: {
			transport: "rpc",
			endpoint: "apps/getBySlugWithTools",
			_aggregateNamespace: "fixture",
			_sourceAppId: sourceApp,
			_discoveryShard: true,
		},
	});
	cached.tools = [tool];
	cached.metadata = {
		mcpConfig: {
			authMode: "authenticated",
			capabilities: [],
			enforcePolicies: false,
			codeMode: true,
			toolScopes: { fixture: ["mcp:apps.read"] },
		},
	};
	listSummariesByApps.mockReset();
	listSummariesByApps.mockResolvedValue({
		summariesByApp: {
			[sourceApp]: [{ ...SKILL_ROW, toolIds: [tool.id] }],
		},
	});
	const server = await buildMcpServer(
		cached,
		{ authType: "oauth", scopes: ["mcp:apps.read"] },
		{ ...createEnv(), LOADER: {} } as CloudflareEnv,
		createExecutionContext(),
		undefined,
		undefined,
		undefined,
		undefined,
		"code",
		undefined,
		undefined,
		undefined,
		false,
		async (row) => row,
	);
	const { request } = await connectLegacyClient(server);
	const invoke = (callable: string, args: Record<string, unknown> = {}) =>
		request("tools/call", {
			name: "code",
			arguments: { invocation: { callable, args } },
		});
	expect(
		(await invoke("codemode.__runtime")).result?.structuredContent,
	).toMatchObject({ result: { mode: "stateless" } });
	expect(listSummariesByApps).not.toHaveBeenCalled();

	const discovered = await invoke("discover.search", {
		namespace: "fixture",
		detail: "full",
	});
	expect(discovered.result?.structuredContent).toMatchObject({
		result: {
			results: [
				expect.objectContaining({
					callable: "fixture.get_item",
					description: expect.stringContaining(SKILL_ROW.title),
				}),
			],
		},
	});
	expect(listSummariesByApps).toHaveBeenCalledOnce();
	expect(tool.description).toBe("Get the fixture item.");
	await server.close();
});

it("serves native schemas without loading aggregate skill guidance", async () => {
	const cached = createCachedData();
	const describeTool = NATIVE_CATALOG_TOOLS[1]!;
	const inputSchema = {
		type: "object" as const,
		properties: { limit: { type: "number" as const } },
	};
	const outputSchema = {
		type: "object" as const,
		properties: { count: { type: "number" as const } },
	};
	const full = catalogRow({
		id: "fixture-tool",
		toolId: "fixture__get_item",
		inputSchema,
		outputSchema,
		config: {
			transport: "rpc",
			endpoint: "apps/getBySlugWithTools",
			_aggregateNamespace: "fixture",
			_sourceAppId: "fixture-schema-source",
		},
	});
	cached.tools = [
		describeTool,
		{
			...full,
			inputSchema: { type: "object", properties: {} },
			outputSchema: null,
			config: { ...full.config, _discoveryShard: true },
		},
	];
	cached.metadata = {
		mcpConfig: {
			codeMode: true,
			authMode: "authenticated",
			capabilities: [],
			enforcePolicies: false,
			toolScopes: { fixture: ["mcp:apps.read"] },
		},
	};
	listSummariesByApps.mockClear();
	const loadDefinition = vi.fn(async () => full);
	const server = await buildMcpServer(
		cached,
		{ authType: "oauth", scopes: ["mcp:catalog.read", "mcp:apps.read"] },
		createEnv(),
		createExecutionContext(),
		undefined,
		undefined,
		undefined,
		undefined,
		describeTool.toolId,
		undefined,
		undefined,
		undefined,
		false,
		loadDefinition,
	);
	try {
		const { request } = await connectLegacyClient(server);
		const response = await request("tools/call", {
			name: describeTool.toolId,
			arguments: { callable: "fixture.get_item" },
		});
		expect(response.result?.structuredContent).toMatchObject({
			callable: "fixture.get_item",
			parameters: inputSchema,
			outputSchema,
		});
		expect(loadDefinition).toHaveBeenCalledOnce();
		expect(listSummariesByApps).not.toHaveBeenCalled();
	} finally {
		await server.close();
	}
});

it("keeps interleaved factory-built caller catalogs isolated on the shared handler", async () => {
	const { McpServer } = await import("@modelcontextprotocol/server");
	let release!: () => void;
	const barrier = new Promise<void>((resolve) => {
		release = resolve;
	});
	let entered!: () => void;
	const rankingStarted = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const rankAlpha = vi.fn(async () => {
		entered();
		await barrier;
		return {
			rankedIds: ["alpha.get_item"],
			executionAttempts: [],
			usagePersistence: "persisted" as const,
		};
	});
	const rankBeta = vi.fn(async () => ({
		rankedIds: [],
		executionAttempts: [],
		usagePersistence: "persisted" as const,
	}));
	const make = (slug: string, scopes: string[]) => {
		getApiClient.mockReturnValueOnce({
			skills: { listByApp, getRunArtifact },
			cognitiveRuntime: {
				rankDiscovery: slug === "alpha" ? rankAlpha : rankBeta,
			},
		} as unknown as ReturnType<typeof getApiClient>);
		const cached = createCachedData();
		cached.app.slug = slug;
		cached.app.organizationId = slug;
		cached.metadata = {
			mcpConfig: {
				toolScopes: {
					[slug + "__get_item"]: ["mcp:apps.read"],
					[slug + "__list_items"]: ["mcp:apps.read"],
				},
			},
		} as CachedAppData["metadata"];
		const context = buildServerContext(
			new McpServer({ name: slug, version: "1" }),
			cached,
			{ authType: "oauth", scopes },
			createEnv(),
			createExecutionContext(),
		);
		context.loadedTools.set(
			slug + "__get_item",
			catalogRow({
				toolId: slug + "__get_item",
				// Both rows must match equally so the clear-winner shortcut cannot
				// bypass the pending semantic ranking this test interleaves.
				title: "Manage items",
				description: "Manage items",
				config: {
					transport: "rpc",
					endpoint: "apps/get",
					_aggregateNamespace: slug,
					_aggregateTediRemoteName: "get_item",
				},
			}),
		);
		context.loadedTools.set(
			slug + "__list_items",
			catalogRow({
				toolId: slug + "__list_items",
				title: "Manage items",
				description: "Manage items",
				config: {
					transport: "rpc",
					endpoint: "apps/list",
					_aggregateNamespace: slug,
					_aggregateTediRemoteName: "list_items",
				},
			}),
		);
		return context;
	};
	const alpha = make("alpha", ["mcp:apps.read"]);
	const beta = make("beta", ["mcp:catalog.read"]);
	expect(alpha.toolHandler).toBe(beta.toolHandler);
	const call = (context: typeof alpha) =>
		context.toolHandler.execute({ query: "" }, {
			config: { transport: "catalog", endpoint: "catalog/search" },
			env: context.env,
			catalogTransport: context.catalogTransport,
		} as import("./handler-types").ToolExecutionContext<
			import("@tedix/api-contract/schemas/tool-adapter-config").ToolConfig
		>);
	const [a, b, again] = await Promise.all([
		call(alpha),
		call(beta),
		call(alpha),
	]);
	expect(JSON.stringify(a.data)).toContain("alpha.get_item");
	expect(JSON.stringify(a.data)).not.toContain("beta.get_item");
	expect(JSON.stringify(b.data)).toContain("beta.get_item");
	expect(JSON.stringify(b.data)).not.toContain("alpha.get_item");
	expect(JSON.stringify(b.data)).toContain('"authorized":false');
	expect(JSON.stringify(a.data)).toContain('"authorized":true');
	expect(JSON.stringify(again.data)).toContain("alpha.get_item");
	const rankedCall = (context: typeof alpha) =>
		context.toolHandler.execute({ query: "manage items" }, {
			config: { transport: "catalog", endpoint: "catalog/search" },
			env: context.env,
			catalogTransport: context.catalogTransport,
		} as import("./handler-types").ToolExecutionContext<
			import("@tedix/api-contract/schemas/tool-adapter-config").ToolConfig
		>);
	const alphaPending = rankedCall(alpha);
	try {
		await rankingStarted;
		const betaResult = await rankedCall(beta);
		expect(JSON.stringify(betaResult.data)).toContain("beta.get_item");
		expect(JSON.stringify(betaResult.data)).not.toContain("alpha.get_item");
		expect(JSON.stringify(betaResult.data)).toContain('"authorized":false');
		expect(rankBeta).not.toHaveBeenCalled();
	} finally {
		release();
	}
	const alphaResult = await alphaPending;
	expect(rankAlpha).toHaveBeenCalledOnce();
	expect(rankAlpha.mock.calls[0]).toEqual([
		expect.objectContaining({
			candidates: [
				expect.objectContaining({ id: "alpha.get_item" }),
				expect.objectContaining({ id: "alpha.list_items" }),
			],
		}),
	]);
	expect(JSON.stringify(alphaResult.data)).toContain('"order":"jev"');
	expect(JSON.stringify(alphaResult.data)).toContain('"authorized":true');
	expect(JSON.stringify(alphaResult.data)).not.toContain("beta.get_item");
});

import { buildNativeBootstrap } from "./registration/bootstrap";
import { McpNativeBootstrapSchema } from "@tedix/api-contract/schemas/mcp-native-transport";

describe("native request-private bootstrap", () => {
	const rows = () => NATIVE_CATALOG_TOOLS.map((tool) => ({ ...tool }));
	const cached = (org = "fictional-org") => {
		const c = createCachedData();
		c.app.organizationId = org;
		c.organizationId = org;
		c.tools = rows();
		c.metadata = {
			mcpConfig: {
				codeMode: true,
				authMode: "authenticated",
				capabilities: {},
				enforcePolicies: false,
			},
		} as unknown as CachedAppData["metadata"];
		return c;
	};
	it("refuses absent, duplicate, invalid, wrong-org, missing scopes and forceCodeMode without lending authority", () => {
		const c = cached();
		const agent = buildServerContext(
			{} as McpServer,
			c,
			{
				authType: "oauth",
				organizationId: "fictional-org",
				scopes: ["mcp:catalog.read"],
			},
			createEnv(),
			createExecutionContext(),
		);
		for (const row of c.tools) agent.loadedTools.set(row.toolId, row);
		expect(buildNativeBootstrap(agent, c.tools).nativeCatalog.status).toBe(
			"usable",
		);
		for (const registry of [
			[],
			[...c.tools, c.tools[0]!],
			[c.tools[0]!],
			c.tools.map((row) => ({
				...row,
				config: { ...row.config, nativeDirect: "true" },
			})),
		] as (typeof c.tools)[])
			expect(buildNativeBootstrap(agent, registry).nativeCatalog.status).toBe(
				"unavailable",
			);
		for (const caller of [
			undefined,
			{ authType: "anonymous" as const, organizationId: "fictional-org" },
			{
				authType: "oauth" as const,
				organizationId: "other-org",
				scopes: ["mcp:catalog.read"],
			},
			{
				authType: "oauth" as const,
				organizationId: "fictional-org",
				scopes: ["mcp:work.read"],
			},
			{
				authType: "oauth" as const,
				organizationId: "fictional-org",
				scopes: ["mcp:catalog.read"],
				forceCodeMode: true,
			},
		]) {
			const result = buildNativeBootstrap(
				{ ...agent, callerIdentity: caller },
				c.tools,
			);
			expect(result.nativeCatalog.status).toBe("unavailable");
			if (
				!caller ||
				caller.authType === "anonymous" ||
				caller.organizationId !== "fictional-org"
			)
				expect(result.nativeContext).toBeNull();
		}
	});
});
