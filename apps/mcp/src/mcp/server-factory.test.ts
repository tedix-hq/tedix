import {
	InMemoryTransport,
	McpServer,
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
import type {
	McpDirectoryReadHandler,
	McpCompletionHandler,
} from "@tedix/mcp-shared/transport-options";
import {
	GetSkillResultSchema,
	ListSkillsResultSchema,
} from "@tedix/mcp-shared/skills";
import { parseSkillFrontmatter } from "@tedix/api-contract/utils/skill-frontmatter";
import { NATIVE_CATALOG_TOOLS } from "./native-catalog-tools";
import { buildNativeBootstrap } from "./registration/bootstrap";
import { MCP_SKILL_MAX_RESOURCES, sha256Digest } from "./skill-document";
import { registerSkillResources } from "./skill-resource-registration";
import {
	buildMcpServer,
	buildServerContext,
	getAppContext,
} from "./server-factory";
import type { CachedAppData } from "./app-context-cache";
import type { AppTool, CallerIdentity, ServerContext } from "./server-context";
import { extractCallerIdentity } from "./caller-identity-headers";
import { __resetSkillSnapshotCache } from "./skill-snapshot-cache";
import * as toolExecution from "./tool-execution";
import * as analytics from "./utils/analytics";
// Load the tool registration graph during collection, before timing any calls.
import "./widget-tool-registration";

beforeEach(() => {
	// Tests reuse the app ID with different skill rows.
	__resetSkillSnapshotCache();
	listByApp.mockReset().mockResolvedValue({ skills: [] });
	listSummariesByApps.mockReset().mockResolvedValue({ summariesByApp: {} });
	getRunArtifact.mockReset();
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

function buildTestServer(
	app = createCachedData(),
	{
		caller,
		env = createEnv(),
		tool,
		loadDefinition,
	}: {
		caller?: CallerIdentity;
		env?: CloudflareEnv;
		tool?: string;
		loadDefinition?: ServerContext["loadDiscoveryTool"];
	} = {},
) {
	return buildMcpServer(
		app,
		caller,
		env,
		createExecutionContext(),
		undefined,
		undefined,
		undefined,
		undefined,
		tool,
		undefined,
		undefined,
		undefined,
		false,
		loadDefinition,
	);
}

it("rebuilds the projected tool catalog when routing provides a new app snapshot", async () => {
	const app = { id: "app-versioned", slug: "versioned", name: "Versioned" };
	const env = createEnv();

	await getAppContext(app.id, app.slug, env, { app, tools: [] });
	const after = await getAppContext(app.id, app.slug, env, {
		app,
		tools: [catalogRow({ toolId: "new_tool" })],
	});
	expect(after.tools.map(({ toolId }) => toolId)).toEqual(["new_tool"]);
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
			expect(firstContext.app.slug).toBe(app.slug);
			expect(secondContext.app.slug).toBe(app.slug);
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

		expect(identity).toMatchObject({
			authType: "oauth",
			workflowStepId: undefined,
			skillRunId: undefined,
			skillId: undefined,
			workflowStepName: undefined,
			workflowStepCount: undefined,
			workflowIdempotencyKey: undefined,
		});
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
	await request("initialize", {
		protocolVersion: "2025-11-25",
		capabilities: {},
		clientInfo: { name: "legacy-test-client", version: "0.0.1" },
	});
	await clientTransport.send({
		jsonrpc: "2.0",
		method: "notifications/initialized",
	} as never);
	return { request };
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
		const server = await buildTestServer(cachedData);
		const { request } = await connectLegacyClient(server);
		const response = await request("resources/templates/list");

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
	listByApp.mockResolvedValue({ skills: rows });
	return connectLegacyClient(await buildTestServer());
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
		expect(response.error?.code).toBe(-32602);
	});
});

describe("skill:// resource reads — unknown skill/file are protocol errors, not 200 prose", () => {
	it("keeps flat skill reads on the serving app when an override has the same slug", async () => {
		const server = new McpServer({ name: "test", version: "1.0.0" });
		const agent = buildServerContext(
			server,
			createCachedData(),
			undefined,
			createEnv(),
			createExecutionContext(),
		);
		const ownSkill = {
			...SKILL_ROW,
			slug: "foo",
			source: "d1" as const,
			content: "# Own skill",
			files: { "guide.md": "Own guide" },
		};
		const otherSkill = {
			...ownSkill,
			id: "skill_other",
			appId: "app_other",
			appSlugOverride: "other",
			content: "# Other skill",
			files: { "guide.md": "Other guide" },
		};
		registerSkillResources(
			agent,
			new Map([
				[otherSkill.id, otherSkill],
				[ownSkill.id, ownSkill],
			]),
			new Set(["other/foo", "tedix/foo"]),
			new Map(),
		);
		const { request } = await connectLegacyClient(server);

		// The app's canonical URI is tedix/foo, so the flat read uses a template.
		for (const [uri, expected] of [
			["skill://foo/SKILL.md", "# Own skill"],
			["skill://foo/guide.md", "Own guide"],
			["skill://other/foo/guide.md", "Other guide"],
		] as const) {
			const response = await request("resources/read", { uri });
			expect(response.error, uri).toBeUndefined();
			expect(response.result?.contents).toMatchObject([
				{ text: expect.stringContaining(expected) },
			]);
		}
	});

	it("does not look up artifacts under an unknown skill", async () => {
		const { request } = await buildServerWithSkill();

		const response = await request("resources/read", {
			uri: "skill://tedix/nope/runs/run-1/output.txt",
		});
		expect(response.error?.code).toBe(-32602);
		expect(response.error?.data?.reason).toBe("resource_not_found");
		expect(getRunArtifact).not.toHaveBeenCalled();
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
	])(
		"sanitizes a run artifact read failure: $label",
		async ({ error, code, message, reason }) => {
			const { request } = await buildServerWithSkill();
			getRunArtifact.mockRejectedValueOnce(error);

			const { error: rpcError } = await request("resources/read", {
				uri: "skill://tedix/deploy-widget/runs/run-1/output.txt",
			});

			expect(getRunArtifact).toHaveBeenCalledWith({
				runId: "run-1",
				path: "output.txt",
				skillId: SKILL_ROW.id,
			});
			expect(rpcError).toMatchObject({ code, message });
			expect(rpcError?.data?.reason).toBe(reason);
			expect(JSON.stringify(rpcError)).not.toContain(error.message);
		},
	);

	it("returns resource_not_found for inherited skill file names", async () => {
		const { request } = await buildServerWithSkill();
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
		const server = await buildTestServer();
		const { tedixSkillDirectoryReadHandler } = server as unknown as {
			tedixSkillDirectoryReadHandler: McpDirectoryReadHandler;
		};

		expect(() => tedixSkillDirectoryReadHandler({ uri })).toThrow(
			/^Invalid URI$/,
		);
	},
);

it("only lists skill directories and completions allowed by app ownership and resource limits", async () => {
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
		const server = await buildTestServer(cached);
		const { tedixSkillDirectoryReadHandler, tedixSkillCompletionHandler } =
			server as unknown as {
				tedixSkillDirectoryReadHandler: McpDirectoryReadHandler;
				tedixSkillCompletionHandler: McpCompletionHandler;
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
			{
				directoryReadHandler: tedixSkillDirectoryReadHandler,
				completionHandler: tedixSkillCompletionHandler,
			},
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

	for (const [name, values] of [
		["skill_name", ["deploy-widget", "guidance-skill"]],
		["app_slug", ["guidance"]],
	]) {
		const response = await request("completion/complete", {
			ref: {
				type: "ref/resource",
				uri: "skill://{app_slug}/{skill_name}/SKILL.md",
			},
			argument: { name, value: "" },
		});
		expect(response.result?.completion, String(name)).toMatchObject({ values });
	}

	for (const uri of [
		"skill://tedix/oversized-skill/",
		"skill://guidance-skill/",
	]) {
		const denied = await request("resources/directory/read", { uri });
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

function catalogRow(overrides: Partial<AppTool> = {}): AppTool {
	return {
		...NATIVE_CATALOG_TOOLS[0]!,
		...overrides,
	};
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
	const server = await buildTestServer(cached);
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
	const server = await buildTestServer(cached, {
		caller: { authType: "service" },
	});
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
	config: NonNullable<AppTool["config"]>;
	args?: Record<string, unknown>;
	deadline: number;
}>([
	{
		config: { endpoint: "kernelRuntime/retryRun", timeout: 30_000 },
		deadline: 60_000,
	},
	{
		config: { endpoint: "kernelRuntime/retryRun", timeout: 140_000 },
		deadline: 140_000,
	},
	{
		config: { endpoint: "browser/extractMarkdown" },
		args: { timeoutMs: 60_000, waitForTimeoutMs: 60_000 },
		deadline: 135_000,
	},
])(
	"uses hydrated $config.endpoint settings for a $deadline ms response budget",
	async ({ config, args, deadline }) => {
		const cached = createCachedData();
		const tool = "fixture__run_action";
		cached.tools = [
			catalogRow({
				toolId: tool,
				config: { _discoveryShard: true },
			}),
		];
		const server = await buildTestServer(cached, {
			caller: { authType: "service" },
			tool,
			loadDefinition: async (row) => ({ ...row, config }),
		});
		expect(server.toolResponseTimeoutMs(tool, args)).toBe(deadline);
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
	listSummariesByApps.mockResolvedValue({
		summariesByApp: {
			[sourceApp]: [{ ...SKILL_ROW, toolIds: [tool.id] }],
		},
	});
	const server = await buildTestServer(cached, {
		caller: { authType: "oauth", scopes: ["mcp:apps.read"] },
		env: { ...createEnv(), LOADER: {} } as CloudflareEnv,
		tool: "code",
		loadDefinition: async (row) => row,
	});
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
	const server = await buildTestServer(cached, {
		caller: {
			authType: "oauth",
			scopes: ["mcp:catalog.read", "mcp:apps.read"],
		},
		tool: describeTool.toolId,
		loadDefinition: async () => full,
	});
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
		expect(listSummariesByApps).not.toHaveBeenCalled();
	} finally {
		await server.close();
	}
});

it("keeps interleaved factory-built caller catalogs isolated on the shared handler", async () => {
	const ranking = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const rankAlpha = async () => {
		ranking.resolve();
		await release.promise;
		return {
			rankedIds: ["alpha.get_item"],
			executionAttempts: [],
			usagePersistence: "persisted" as const,
		};
	};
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
		// Equal matches force the discovery request to wait for ranking.
		for (const [name, endpoint] of [
			["get_item", "apps/get"],
			["list_items", "apps/list"],
		] as const) {
			const toolId = `${slug}__${name}`;
			context.loadedTools.set(
				toolId,
				catalogRow({
					toolId,
					title: "Cerulean sprockets",
					description: "Cerulean sprockets",
					config: {
						transport: "rpc",
						endpoint,
						_aggregateNamespace: slug,
						_aggregateTediRemoteName: name,
					},
				}),
			);
		}
		return context;
	};
	const alpha = make("alpha", ["mcp:apps.read"]);
	const beta = make("beta", ["mcp:catalog.read"]);
	const search = (context: ServerContext) =>
		context.toolHandler.execute({ query: "cerulean sprockets" }, {
			config: { transport: "catalog", endpoint: "catalog/search" },
			env: context.env,
			catalogTransport: context.catalogTransport,
		} as import("./handler-types").ToolExecutionContext<
			import("@tedix/api-contract/schemas/tool-adapter-config").ToolConfig
		>);
	const alphaPending = search(alpha);
	try {
		await ranking.promise;
		expect((await search(beta)).data).toMatchObject({
			results: [
				{ callable: "beta.get_item", authorized: false },
				{ callable: "beta.list_items", authorized: false },
			],
		});
		expect(rankBeta).not.toHaveBeenCalled();
	} finally {
		release.resolve();
	}
	expect((await alphaPending).data).toMatchObject({
		results: [
			{ callable: "alpha.get_item", authorized: true },
			{ callable: "alpha.list_items", authorized: true },
		],
	});
});

describe("native request-private bootstrap", () => {
	it("refuses absent, duplicate, invalid, wrong-org, missing scopes and forceCodeMode without lending authority", () => {
		const cached = createCachedData();
		cached.app.organizationId = "fictional-org";
		const caller: CallerIdentity = {
			authType: "oauth",
			organizationId: "fictional-org",
			scopes: ["mcp:catalog.read"],
		};
		const agent = buildServerContext(
			{} as McpServer,
			cached,
			caller,
			createEnv(),
			createExecutionContext(),
		);
		const registry = NATIVE_CATALOG_TOOLS;
		expect(buildNativeBootstrap(agent, registry).nativeCatalog.status).toBe(
			"usable",
		);
		for (const invalidRegistry of [
			[],
			[...registry, registry[0]!],
			[registry[0]!],
			registry.map((row) => ({
				...row,
				config: { ...row.config, nativeDirect: "true" },
			})),
		]) {
			expect(
				buildNativeBootstrap(agent, invalidRegistry).nativeCatalog.status,
			).toBe("unavailable");
		}
		for (const [callerIdentity, hasContext] of [
			[undefined, false],
			[{ ...caller, authType: "anonymous" }, false],
			[{ ...caller, organizationId: "other-org" }, false],
			[{ ...caller, scopes: ["mcp:work.read"] }, true],
			[{ ...caller, forceCodeMode: true }, true],
		] satisfies [CallerIdentity | undefined, boolean][]) {
			const result = buildNativeBootstrap(
				{ ...agent, callerIdentity },
				registry,
			);
			expect(result.nativeCatalog.status).toBe("unavailable");
			expect(result.nativeContext !== null).toBe(hasContext);
		}
	});
});
