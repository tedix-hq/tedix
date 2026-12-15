import {
	classifyWriteRisk,
	isWriteCapable,
	type McpTool,
} from "./write-tool-policy";
import {
	normalizeOsSheetCellAddress,
	readEditTargetOutput,
} from "./write-edit-target";
import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import { planWriteCall, validateProposedCall } from "./write-call-plan";
import * as z from "zod";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import { applyInputSchemaDefaults } from "@tedix/mcp-shared/schema-normalization";
import type { DbClient } from "@tedix/db/client";
import { MockLanguageModelV3 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { KernelRouteDecision } from "./route-schema";
import {
	planKernelWriteProposal,
	type WriteProposalEnv,
} from "./write-proposal";
import { clearWriteCatalogCacheForTests } from "./write-proposal-catalog";
import { renderWriteDeclined } from "./write-proposal-declines";

const mocks = vi.hoisted(() => ({
	getAppBySlugForOrg: vi.fn(),
	selectJevAction: vi.fn(),
	getOsOutput: vi.fn(async () => undefined),
	getOsOutputRevision: vi.fn(async () => undefined),
	readOpenWorkRequests: vi.fn(async () => [] as unknown[]),
	readWorkCreateProjects: vi.fn(async (): Promise<string | null> => null),
}));
vi.mock("./work-create-projects", async (importOriginal) => ({
	...(await importOriginal<typeof import("./work-create-projects")>()),
	readWorkCreateProjects: mocks.readWorkCreateProjects,
}));
vi.mock("./open-work-requests", async (importOriginal) => ({
	...(await importOriginal<typeof import("./open-work-requests")>()),
	readOpenWorkRequests: mocks.readOpenWorkRequests,
}));
vi.mock("../../../services/workspace-output-storage", () => ({
	getOsOutput: mocks.getOsOutput,
}));
vi.mock("../../../services/os-workspace-outputs", () => ({
	getOsOutputRevision: mocks.getOsOutputRevision,
}));
vi.mock("./jev-action-selection", () => ({
	selectJevAction: mocks.selectJevAction,
}));
vi.mock("@tedix/db/queries/apps", () => ({
	getAppBySlugForOrg: mocks.getAppBySlugForOrg,
}));

const DB = {} as unknown as DbClient;

function writeRoute(
	overrides: Partial<KernelRouteDecision> = {},
): KernelRouteDecision {
	return {
		routeKind: "propose_tool_write",
		rationale: "Operator wants to create a Globex invoice.",
		risk: "medium",
		confidence: 0.85,
		answer: null,
		targetTediId: null,
		targetTediLabel: null,
		toolIntent: {
			appSlug: "globex",
			capability: "globex.invoices.create",
			connectionStatus: "connected",
		},
		workflowHint: null,
		clarifyingQuestion: null,
		evidenceExpectation: null,
		...overrides,
	};
}

interface RecordedCall {
	headers: Headers;
	method: string;
	params: Record<string, unknown>;
}

function modernReply(
	body: { id: unknown; method: string },
	json: { result?: object },
) {
	if (!json.result) return { ...json, id: body.id };
	return {
		...json,
		id: body.id,
		result: {
			resultType: "complete",
			...(body.method === "tools/call" ? { content: [] } : {}),
			...json.result,
		},
	};
}

function mcpService(
	handler: (body: { method: string; params: Record<string, unknown> }) => {
		status?: number;
		json: { jsonrpc: string; result?: object };
	},
) {
	const calls: RecordedCall[] = [];
	return {
		calls,
		fetch: async (_input: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}"));
			const headers = new Headers(init?.headers);
			// The real gateway rejects legacy requests before dispatching tools.
			if (
				headers.get("MCP-Protocol-Version") !== MCP_MODERN_PROTOCOL_VERSION ||
				headers.get("Mcp-Method") !== body.method ||
				body.params?._meta?.["io.modelcontextprotocol/protocolVersion"] !==
					MCP_MODERN_PROTOCOL_VERSION ||
				!body.params?._meta?.["io.modelcontextprotocol/clientCapabilities"] ||
				(body.method === "tools/call" &&
					headers.get("Mcp-Name") !== body.params.name)
			)
				return new Response("Unsupported MCP request", { status: 400 });
			calls.push({
				headers,
				method: body.method,
				params: body.params,
			});
			const { status = 200, json } = handler(body);
			return new Response(JSON.stringify(modernReply(body, json)), {
				status,
				headers: { "content-type": "application/json" },
			});
		},
	};
}

function rpcResult(result: object) {
	return { json: { jsonrpc: "2.0", result } };
}

function toolList(...tools: McpTool[]) {
	return rpcResult({
		ttlMs: 0,
		cacheScope: "private",
		tools: tools.map((tool) => ({
			...tool,
			inputSchema: { type: "object", ...tool.inputSchema },
		})),
	});
}

function codeResult(result: unknown) {
	return rpcResult({
		structuredContent: { executionId: "test-execution", result },
	});
}

const invoiceTool = {
	name: "globex__create_invoice",
	description: "Create a draft invoice",
	annotations: { destructiveHint: true },
	inputSchema: {
		properties: {
			amount: { type: "number" },
			customerName: { type: "string" },
		},
		required: ["amount"],
	},
};

function globexProvider(body: { method: string }) {
	if (body.method !== "tools/list")
		return {
			json: { jsonrpc: "2.0", error: { code: -32601, message: "unexpected" } },
		};
	return toolList({ name: "globex__invoice_render" }, invoiceTool, {
		name: "globex__get_invoices",
		annotations: { readOnlyHint: true },
		inputSchema: { properties: { limit: { type: "number" } } },
	});
}

function objectModel(
	object: unknown,
	firstResponse?: { text: string },
): MockLanguageModelV3 {
	const responses = firstResponse ? [firstResponse.text] : [];
	return new MockLanguageModelV3({
		doGenerate: async () => ({
			finishReason: "stop",
			usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			warnings: [],
			content: [
				{ type: "text", text: responses.shift() ?? JSON.stringify(object) },
			],
		}),
	});
}

function baseEnv(
	service: ReturnType<typeof mcpService>,
	overrides: Partial<WriteProposalEnv> = {},
): WriteProposalEnv {
	return {
		MCP_SERVICE: service,
		MCP_URL: "https://mcp.tedix.dev",
		PLATFORM_SERVICE_TOKEN: "svc-token",
		...overrides,
	};
}

beforeEach(() => {
	clearWriteCatalogCacheForTests();
	mocks.readWorkCreateProjects.mockReset();
	mocks.readWorkCreateProjects.mockResolvedValue(null);
	mocks.selectJevAction.mockReset();
	mocks.selectJevAction.mockImplementation(async ({ candidates }) => ({
		toolName: candidates[0]?.id ?? null,
		reason: "selected",
	}));
	mocks.getAppBySlugForOrg.mockReset();
	mocks.getAppBySlugForOrg.mockImplementation(
		async (_db: unknown, slug: string) =>
			slug === "globex-tedix" ? { slug } : null,
	);
});

describe("write tool policy", () => {
	it("excludes declared reads but gates writes and undeclared tools", () => {
		const read = { name: "delete_all", annotations: { readOnlyHint: true } };
		const readsAndWrites = {
			...read,
			annotations: { ...read.annotations, destructiveHint: true },
		};
		const undeclared = { name: "createJiraIssue" };

		expect(isWriteCapable(read)).toBe(false);
		expect(isWriteCapable(readsAndWrites)).toBe(true);
		expect(isWriteCapable(undeclared)).toBe(true);
		expect(classifyWriteRisk(undeclared)).toBe("high");
		for (const annotations of [
			{ readOnlyHint: false },
			{ destructiveHint: false },
		]) {
			expect(isWriteCapable({ name: "acme_thing", annotations })).toBe(true);
		}
	});

	const bounded = {
		"com.tedix/policy": {
			riskTier: "bounded_write",
			blastRadius: "single_resource",
		},
	};

	it("requires bounded policy for a routine write and honors higher impact signals", () => {
		const tool = {
			name: "add_contact",
			annotations: { destructiveHint: false },
		};
		expect(classifyWriteRisk(tool)).toBe("high");
		expect(classifyWriteRisk({ ...tool, _meta: bounded })).toBe("low");
		expect(
			classifyWriteRisk({
				...tool,
				_meta: bounded,
				annotations: { destructiveHint: true },
			}),
		).toBe("high");
		expect(
			classifyWriteRisk({
				...tool,
				_meta: {
					"com.tedix/policy": {
						riskTier: "external_side_effect",
						blastRadius: "external_system",
					},
				},
			}),
		).toBe("high");
		expect(
			classifyWriteRisk({
				...tool,
				_meta: {
					"com.tedix/policy": {
						riskTier: "high_impact_write",
						blastRadius: "tenant",
					},
				},
			}),
		).toBe("high");
	});

	it("keeps destructive, money, message and authority actions high risk despite bounded policy", () => {
		for (const name of [
			"purge_account",
			"transfer_funds",
			"create_invoice",
			"gmail__send_message",
			"grant_access",
		]) {
			expect(
				classifyWriteRisk({
					name,
					_meta: bounded,
					annotations: { destructiveHint: false },
				}),
			).toBe("high");
		}
	});
});

it("describes a rename once and reuses the schema for a new title", async () => {
	const service = mcpService(() =>
		codeResult(
			JSON.stringify([
				{
					callable: "kernel.rename_conversation",
					annotations: { readOnlyHint: false },
					parameters: {
						type: "object",
						properties: {
							conversationId: { type: "string" },
							title: { type: "string" },
						},
						required: ["conversationId", "title"],
					},
				},
			]),
		),
	);
	mocks.getAppBySlugForOrg.mockImplementation(async (_db, slug: string) =>
		slug === "tedix-unified" ? { slug } : null,
	);
	const model = objectModel(null);
	const base = {
		db: DB,
		env: baseEnv(service),
		organizationId: "org-1",
		route: writeRoute({
			toolIntent: {
				appSlug: "tedix-unified",
				capability: "conversations.update",
				connectionStatus: "connected",
			},
		}),
		actingUserId: "user-123",
		gatewayContext: { organizationId: "org-1", sessionKey: "home:os:abc" },
		model,
	};

	const first = await planKernelWriteProposal({
		...base,
		content: "Rename this conversation to Q3 plan",
	});
	expect(first).toMatchObject({
		toolName: "kernel.rename_conversation",
		args: { conversationId: "home:os:abc", title: "Q3 plan" },
		transport: "codemode",
	});
	const second = await planKernelWriteProposal({
		...base,
		content: "Rename this conversation to Q4 plan",
	});
	expect(second?.args).toEqual({
		conversationId: "home:os:abc",
		title: "Q4 plan",
	});
	expect(mocks.selectJevAction).not.toHaveBeenCalled();
	expect(model.doGenerateCalls).toHaveLength(0);
	expect(service.calls.map((call) => call.method)).toEqual(["tools/call"]);
	const code = (service.calls[0]?.params.arguments as { code?: string })?.code;
	expect(code).toContain("discover.describe");
	expect(code).toContain('".rename_conversation"');
});

describe("planKernelWriteProposal — answering a Work request by title", () => {
	it("gives the argument pass the operator's open requests with ids and versions", async () => {
		mocks.readOpenWorkRequests.mockResolvedValueOnce([
			{
				requestId: "req-1",
				version: 2,
				kind: "handoff",
				subject: "Onboarding proposal: Q3 plan",
				workItemTitle: "Q3 plan",
			},
		]);
		const service = mcpService(({ method }) =>
			method === "tools/list"
				? toolList({ name: "code" })
				: codeResult(
						JSON.stringify([
							{
								callable: "work.respond_work_interaction",
								annotations: { readOnlyHint: false },
								parameters: {
									type: "object",
									properties: {
										requestId: { type: "string" },
										expectedRequestVersion: { type: "integer" },
										responseKind: { type: "string" },
									},
									required: [
										"requestId",
										"expectedRequestVersion",
										"responseKind",
									],
								},
							},
						]),
					),
		);
		mocks.getAppBySlugForOrg.mockImplementation(async (_db, slug: string) =>
			slug === "tedix-unified" ? { slug } : null,
		);
		const model = objectModel({
			toolName: "work.respond_work_interaction",
			args: {
				requestId: "req-1",
				expectedRequestVersion: 2,
				responseKind: "handoff_accepted",
			},
			reasoning: "accept",
		});
		const generate = vi.spyOn(model, "doGenerate");
		const proposal = await planKernelWriteProposal({
			db: DB,
			env: baseEnv(service),
			organizationId: "org-1",
			route: writeRoute({
				toolIntent: {
					appSlug: "tedix-unified",
					capability: null,
					connectionStatus: "connected",
				},
			}),
			actingUserId: "user-123",
			content: "Accept the onboarding proposal 'Q3 plan'",
			model,
		});
		expect(proposal?.toolName).toBe("work.respond_work_interaction");
		expect(mocks.selectJevAction).not.toHaveBeenCalled();
		const prompt = JSON.stringify(generate.mock.calls[0]?.[0].prompt);
		expect(prompt).toContain("requestId=req-1 version=2");
	});
});

describe("readEditTargetOutput", () => {
	const OUTPUT_ID = "00000000-0000-4000-8000-0000000000a1";
	const output = {
		id: OUTPUT_ID,
		kind: "document",
		title: "Plan",
		status: "active",
		currentRevisionId: "rev-1",
	};
	const revision = (sources: unknown[]) => ({
		id: "rev-1",
		outputId: OUTPUT_ID,
		revision: 3,
		content:
			'{"kind":"document","blocks":[{"type":"paragraph","text":"First draft."}]}',
		accessEnvelope: JSON.stringify({ version: 1, sources }),
	});
	it("reads the current body once when the same output is named in different cases", async () => {
		mocks.getOsOutput.mockClear();
		mocks.getOsOutput.mockResolvedValueOnce(output as never);
		mocks.getOsOutputRevision.mockResolvedValueOnce(revision([]) as never);
		const target = await readEditTargetOutput({
			db: DB,
			organizationId: "org-1",
			viewer: { userIds: [] },
			texts: [`append a paragraph to ${OUTPUT_ID}`, OUTPUT_ID.toUpperCase()],
		});
		expect(JSON.parse(target ?? "null")).toMatchObject({
			outputId: OUTPUT_ID,
			kind: "document",
			revision: 3,
			content: expect.stringContaining("First draft."),
		});
		expect(mocks.getOsOutput).toHaveBeenCalledExactlyOnceWith(DB, {
			organizationId: "org-1",
			outputId: OUTPUT_ID,
		});
	});
	it("skips a revision belonging to another output and caps the returned body", async () => {
		const otherId = "00000000-0000-4000-8000-0000000000b2";
		mocks.getOsOutput
			.mockResolvedValueOnce(output as never)
			.mockResolvedValueOnce({ ...output, id: otherId } as never);
		mocks.getOsOutputRevision
			.mockResolvedValueOnce({
				...revision([]),
				outputId: "different",
			} as never)
			.mockResolvedValueOnce({
				...revision([]),
				outputId: otherId,
				content: "x".repeat(12001),
			} as never);
		const target = JSON.parse(
			(await readEditTargetOutput({
				db: DB,
				organizationId: "org-1",
				viewer: { userIds: [] },
				texts: [OUTPUT_ID, otherId],
			}))!,
		);
		expect(target).toMatchObject({ outputId: otherId, truncated: true });
		expect(target.content).toHaveLength(12000);
	});
	it("never reads a protected revision", async () => {
		mocks.getOsOutput.mockResolvedValueOnce(output as never);
		mocks.getOsOutputRevision.mockResolvedValueOnce(
			revision([{ kind: "resource" }]) as never,
		);
		expect(
			await readEditTargetOutput({
				db: DB,
				organizationId: "org-1",
				viewer: { userIds: [] },
				texts: [OUTPUT_ID],
			}),
		).toBeNull();
	});
});

describe("canonical Work creation purpose", () => {
	const tool = {
		name: "work.create_work_items",
		description: "Create a proposed Work item",
		inputSchema: {
			type: "object",
			properties: {
				title: { type: "string" },
				description: { type: "string" },
				objectiveId: { type: "string" },
				projectId: { type: "string" },
				parentWorkItemId: { type: "string" },
				workClass: { type: "string" },
			},
			required: ["title"],
		},
	};

	it("repairs a prose-only purpose before proposing, preserving the supplied project", async () => {
		const projectId = "11111111-1111-4111-8111-111111111111";
		const content = `Purpose: track event follow-ups.\nTitle: Follow up\nWhere: project ${projectId}\nCreate ONE work item.`;
		const model = objectModel(
			{
				toolName: tool.name,
				args: {
					title: "Follow up",
					description: "Track event follow-ups",
					projectId,
				},
			},
			{
				text: JSON.stringify({
					toolName: tool.name,
					args: {
						title: "Follow up",
						description: "Purpose: track event follow-ups",
					},
				}),
			},
		);
		const result = await planWriteCall({
			content,
			capability: "work_items.create",
			tools: [tool],
			model,
			paramDefaults: null,
			timeoutMs: 10000,
		});
		expect(result?.args).toEqual({
			title: "Follow up",
			description: "Track event follow-ups",
			projectId,
		});
		expect(model.doGenerateCalls).toHaveLength(2);
	});

	it("plans several Work items from one request into the workspace project", async () => {
		const projectId = "11111111-1111-4111-8111-111111111111";
		const model = objectModel({
			toolName: tool.name,
			args: { title: "Review delegations lack evidence access" },
			additionalArgs: [{ title: "No cost estimate before approving runs" }],
			reasoning: "two items",
		});
		const result = await planWriteCall({
			content: "Create both Work items as described above.",
			earlierRequests: [
				"Item 1: Review delegations lack evidence access. Item 2: No cost estimate before approving runs.",
			],
			capability: "work_items.create",
			tools: [tool],
			model,
			paramDefaults: null,
			timeoutMs: 10000,
			fillMissing: (planned) =>
				planned.projectId ? planned : { ...planned, projectId },
		});
		expect(result).toMatchObject({
			args: { title: "Review delegations lack evidence access", projectId },
			additionalArgs: [
				{ title: "No cost estimate before approving runs", projectId },
			],
		});
		expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain(
			"Item 2: No cost estimate",
		);
	});

	it("never batches a tool other than Work creation", async () => {
		const other = { ...tool, name: "os.rename_os_output" };
		const model = objectModel({
			toolName: other.name,
			args: { title: "A" },
			additionalArgs: [{ title: "B" }],
		});
		const result = await planWriteCall({
			content: "Rename it to A",
			capability: "outputs.update",
			tools: [other],
			model,
			paramDefaults: null,
			timeoutMs: 10000,
		});
		expect(result?.args).toEqual({ title: "A" });
		expect(result).not.toHaveProperty("additionalArgs");
	});

	it("keeps an unresolved project as a clarification and never exposes the planner's raw reason", async () => {
		const onFailure = vi.fn();
		const model = objectModel({
			toolName: "NONE",
			args: null,
			reasoning: "Unknown or ambiguous project; internal planner details",
		});
		expect(
			await planWriteCall({
				content: "Create Follow up in Old Accounts",
				capability: "work_items.create",
				tools: [tool],
				model,
				paramDefaults: null,
				timeoutMs: 10000,
				workProjects: JSON.stringify({
					projects: [
						{ projectId: "a", name: "Accounts" },
						{ projectId: "b", name: "Accounts" },
					],
					truncated: false,
				}),
				onFailure,
			}),
		).toBeNull();
		expect(onFailure).toHaveBeenCalled();
		const message = renderWriteDeclined(
			{ stage: "planner_declined", detail: onFailure.mock.calls[0]?.[0] },
			{ toolIntent: { capability: "work_items.create" } },
		);
		expect(message).toContain("Nothing was created");
		expect(message).not.toContain("internal planner details");
	});

	it.each(["work.create_work_items", "tedix__create_work_items"])(
		"refuses a prose purpose without inventing an operational class (%s)",
		(name) => {
			const named = { ...tool, name };
			const invalid = vi.fn();
			expect(
				validateProposedCall(
					{
						toolName: name,
						args: {
							title: "Follow up",
							description: "Purpose: event follow-ups",
						},
					},
					[named],
					null,
					invalid,
				),
			).toBeNull();
			expect(invalid).toHaveBeenCalledWith([
				"objectiveId",
				"projectId",
				"parentWorkItemId",
				"workClass",
			]);
			expect(
				validateProposedCall(
					{
						toolName: name,
						args: { title: "Follow up", workClass: "objective" },
					},
					[named],
					null,
				),
			).toBeNull();
			expect(
				validateProposedCall(
					{
						toolName: name,
						args: { title: "Repair a failed job", workClass: "incident" },
					},
					[named],
					null,
				)?.args,
			).toEqual({ title: "Repair a failed job", workClass: "incident" });
		},
	);

	it("stores the schema defaults the gateway fills in before its receipt check", () => {
		const withDefaults: McpTool = {
			name: "work.create_work_items",
			inputSchema: {
				properties: {
					title: { type: "string" },
					projectId: { type: "string" },
					priority: { type: "string", default: "normal" },
					requiredCapabilities: {
						type: "array",
						items: { type: "string" },
						default: [],
					},
				},
				required: ["title"],
			},
		};
		const stored = validateProposedCall(
			{
				toolName: withDefaults.name,
				args: { title: "Live work reads", projectId: "project-1" },
			},
			[withDefaults],
			null,
		)?.args;
		expect(stored).toEqual({
			title: "Live work reads",
			projectId: "project-1",
			priority: "normal",
			requiredCapabilities: [],
		});
		// The gateway's native validation leaves the stored call unchanged.
		expect(
			applyInputSchemaDefaults(stored ?? {}, { ...withDefaults.inputSchema }),
		).toEqual(stored);
	});
});

describe("planKernelWriteProposal — positive path", () => {
	it.each([
		{ failure: "malformed JSON", text: "invalid json" },
		{
			failure: "wrong argument type",
			text: JSON.stringify({
				toolName: invoiceTool.name,
				args: { amount: "12" },
			}),
		},
	])("repairs $failure once without executing the write", async ({ text }) => {
		const service = mcpService(globexProvider);
		const model = objectModel(
			{ toolName: invoiceTool.name, args: { amount: 12 } },
			{ text },
		);
		const result = await planKernelWriteProposal({
			db: DB,
			env: baseEnv(service),
			organizationId: "org-1",
			route: writeRoute(),
			content: "Create a draft invoice for 12",
			model,
		});
		expect(result?.args).toEqual({ amount: 12 });
		expect(model.doGenerateCalls).toHaveLength(2);
		expect(service.calls.map((call) => call.method)).toEqual(["tools/list"]);
	});

	it("asks for a missing required field after one failed repair", async () => {
		const service = mcpService(globexProvider);
		const model = objectModel({
			toolName: "globex__create_invoice",
			args: { customerName: "Example" },
		});
		const onDecline = vi.fn();
		const result = await planKernelWriteProposal({
			db: DB,
			env: baseEnv(service),
			organizationId: "org-1",
			route: writeRoute(),
			content: "Create a draft invoice",
			model,
			onDecline,
		});
		expect(result).toBeNull();
		const declined = onDecline.mock.calls[0]?.[0];
		expect(declined.invalidFields).toEqual(["amount"]);
		expect(model.doGenerateCalls).toHaveLength(2);
		expect(service.calls.map((call) => call.method)).toEqual(["tools/list"]);
	});

	it.each([true, false])(
		"uses the canonical title only for the matching edit target (%s)",
		async (matches) => {
			const outputId = "11111111-1111-4111-8111-111111111111";
			mocks.getOsOutput.mockResolvedValueOnce({
				id: outputId,
				kind: "document",
				title: "Project plan",
				status: "active",
				currentRevisionId: "rev-1",
			} as never);
			mocks.getOsOutputRevision.mockResolvedValueOnce({
				id: "rev-1",
				outputId,
				revision: 1,
				content: '{"kind":"document","blocks":[]}',
				accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
			} as never);
			const toolName = "os.patch_os_document";
			const proposal = await planKernelWriteProposal({
				db: DB,
				env: baseEnv(
					mcpService(() =>
						toolList({
							name: toolName,
							annotations: { readOnlyHint: false },
							inputSchema: {
								properties: { outputId: { type: "string" } },
								required: ["outputId"],
							},
						}),
					),
				),
				organizationId: "org-1",
				route: writeRoute(),
				content: `update ${outputId}`,
				model: objectModel({
					toolName,
					args: {
						outputId: matches
							? outputId
							: "22222222-2222-4222-8222-222222222222",
					},
					reasoning: null,
				}),
			});
			expect(proposal).not.toBeNull();
			expect(proposal?.outputTitle).toBe(matches ? "Project plan" : undefined);
		},
	);

	it("keeps a tool schema's $defs resolvable when it nests under args", async () => {
		const defs = { __schema0: { type: "string", maxLength: 20 } };
		const provider = () =>
			toolList({
				...invoiceTool,
				inputSchema: {
					...invoiceTool.inputSchema,
					properties: {
						...invoiceTool.inputSchema.properties,
						customerName: { $ref: "#/$defs/__schema0" },
					},
					$defs: defs,
				},
			});
		const model = objectModel({
			toolName: "globex__create_invoice",
			args: { amount: 100 },
			reasoning: null,
		});
		const generate = vi.spyOn(model, "doGenerate");
		await planKernelWriteProposal({
			db: DB,
			env: baseEnv(mcpService(provider)),
			organizationId: "org-1",
			route: writeRoute(),
			content: "create an invoice",
			model,
		});
		const format = generate.mock.calls.at(-1)?.[0].responseFormat as {
			schema?: {
				$defs?: unknown;
				properties?: { args?: { anyOf?: Array<Record<string, unknown>> } };
			};
		};
		expect(format.schema?.$defs).toEqual(defs);
		expect(format.schema?.properties?.args?.anyOf?.[0]).not.toHaveProperty(
			"$defs",
		);
	});

	it("plans the write call: resolved provider slug, validated tool + args", async () => {
		const service = mcpService(globexProvider);
		const proposal = await planKernelWriteProposal({
			db: DB,
			env: baseEnv(service),
			organizationId: "org-1",
			route: writeRoute(),
			actingUserId: "user-123",
			content: "create a globex invoice over 100 euros for ACME",
			model: objectModel({
				toolName: "globex__create_invoice",
				args: { amount: 100, customerName: "ACME", notAParam: "x" },
				reasoning: "create the requested invoice",
			}),
		});

		expect(proposal).toMatchObject({
			appSlug: "globex-tedix",
			toolName: "globex__create_invoice",
			reasoning: "create the requested invoice",
			riskTier: "high",
			transport: "direct",
			editableFields: [
				{ name: "amount", required: true, schema: { type: "number" } },
				{ name: "customerName", required: false, schema: { type: "string" } },
			],
		});
		expect(proposal?.args).toEqual({ amount: 100, customerName: "ACME" });
		// It only LISTS tools — proposal planning never calls tools/call.
		expect(service.calls.map((c) => c.method)).toEqual(["tools/list"]);
		const list = service.calls[0];
		expect(list?.headers.get("X-Tedix-Host")).toBe(
			"globex-tedix.mcp.tedix.dev",
		);
		expect(list?.headers.get("X-Tedix-Org-Id")).toBe("org-1");
		expect(list?.headers.get("X-Tedix-Acting-User")).toBe("user-123");
		// Tenant control-plane audit marker (kernel actor in apps/mcp).
		expect(list?.headers.get("X-Tedix-Kernel")).toBe("true");

		const candidates = mocks.selectJevAction.mock.calls[0]?.[0].candidates;
		expect(candidates.map(({ id }: { id: string }) => id)).toEqual([
			"globex__create_invoice",
			"globex__invoice_render",
		]);
	});

	it("preserves a long Work brief in an aggregate proposal without executing it", async () => {
		const projectId = "11111111-1111-4111-8111-111111111111";
		const service = mcpService(() =>
			codeResult(
				JSON.stringify([
					{
						callable: "work.create_work_items",
						authorized: true,
						annotations: { readOnlyHint: false },
						parameters: {
							properties: {
								title: { type: "string" },
								description: { type: "string" },
								projectId: { type: "string" },
							},
							required: ["title"],
						},
					},
				]),
			),
		);
		mocks.getAppBySlugForOrg.mockImplementation(async (_db, slug: string) =>
			slug === "tedix-unified" ? { slug } : null,
		);
		const description =
			"Create a demo, source files and playback notes. ".repeat(60);
		const model = objectModel({
			toolName: "work.create_work_items",
			args: { title: "Release proof", description, projectId },
			reasoning: "create the requested work item",
		});
		const proposal = await planKernelWriteProposal({
			db: DB,
			env: baseEnv(service),
			organizationId: "org-1",
			route: writeRoute({
				toolIntent: {
					appSlug: "tedix-unified",
					capability: "work_items.create",
					connectionStatus: "connected",
				},
			}),
			actingUserId: "user-123",
			workWriteGateway: "tedix-unified",
			content: `create the work item titled Release proof in project ${projectId}. Description: ${description}`,
			model,
		});
		expect(proposal).toMatchObject({
			appSlug: "tedix-unified",
			toolName: "work.create_work_items",
			riskTier: "high",
			transport: "codemode",
		});
		expect(proposal?.args).toEqual({
			title: "Release proof",
			description,
			projectId,
		});
		expect(service.calls.map((call) => call.method)).toEqual(["tools/call"]);
		const code = (service.calls[0]?.params.arguments as { code?: string })
			?.code;
		expect(code).toContain("discover.describe");
		expect(code).toContain('"work.create_work_items"');
	});

	it("pins catalog installs to the current gateway and real execution", async () => {
		const installTool = {
			callable: "organizations.install_tenant_mcp_apps",
			description: "Install multiple catalog apps into this tenant gateway",
			annotations: { readOnlyHint: false, destructiveHint: false },
			parameters: {
				type: "object",
				properties: {
					catalogAppQueries: { type: "array", items: { type: "string" } },
					targetAggregatorSlug: { type: "string" },
					dryRun: { type: "boolean" },
				},
				required: ["catalogAppQueries", "targetAggregatorSlug"],
			},
		};
		const service = mcpService(() => codeResult(JSON.stringify([installTool])));
		mocks.getAppBySlugForOrg.mockImplementation(async (_db, slug: string) =>
			slug === "acme-unified" ? { slug } : null,
		);

		const proposal = await planKernelWriteProposal({
			db: DB,
			env: baseEnv(service),
			organizationId: "org-1",
			route: writeRoute({
				toolIntent: {
					appSlug: "acme-unified",
					capability: "catalog.install",
					connectionStatus: "connected",
				},
			}),
			content: "install Google Calendar and Outlook from the catalog",
			model: objectModel({
				toolName: "organizations.install_tenant_mcp_apps",
				args: {
					catalogAppQueries: ["Google Calendar", "Outlook"],
					targetAggregatorSlug: "wrong",
					dryRun: true,
				},
				reasoning: "install both requested apps",
			}),
		});

		expect(proposal).toMatchObject({
			appSlug: "acme-unified",
			toolName: "organizations.install_tenant_mcp_apps",
			args: {
				catalogAppQueries: ["Google Calendar", "Outlook"],
				targetAggregatorSlug: "acme-unified",
				dryRun: false,
			},
			transport: "codemode",
		});
		expect(mocks.selectJevAction).not.toHaveBeenCalled();
	});
});

describe("planKernelWriteProposal — validation", () => {
	it.each([
		{ invalid: "read-only tool", toolName: "globex__get_invoices", args: {} },
		{
			invalid: "oversized arguments",
			toolName: invoiceTool.name,
			args: { amount: 100, customerName: "x".repeat(20_000) },
		},
		{
			invalid: "non-object arguments",
			toolName: invoiceTool.name,
			args: [],
			diagnostic: "Argument planner did not return an object",
		},
	])(
		"rejects $invalid before executing a write",
		async ({ toolName, args, diagnostic }) => {
			const service = mcpService(globexProvider);
			const onDecline = vi.fn();
			const result = await planKernelWriteProposal({
				db: DB,
				env: baseEnv(service),
				organizationId: "org-1",
				route: writeRoute(),
				content: "create an invoice",
				model: objectModel({ toolName, args, reasoning: null }),
				onDecline,
			});
			expect(result).toBeNull();
			expect(service.calls.map((call) => call.method)).toEqual(["tools/list"]);
			if (diagnostic)
				expect(onDecline).toHaveBeenCalledWith({
					stage: "planner_declined",
					detail: diagnostic,
				});
		},
	);
});

describe("planKernelWriteProposal — fail-soft gates", () => {
	it("declines before listing tools without a write route, model or provider", async () => {
		const service = mcpService(globexProvider);
		const base = {
			db: DB,
			env: baseEnv(service),
			organizationId: "org-1",
			content: "create an invoice",
			route: writeRoute(),
		};
		const model = objectModel({
			toolName: "globex__create_invoice",
			args: { amount: 1 },
		});

		expect(await planKernelWriteProposal({ ...base, model: null })).toBeNull();
		expect(
			await planKernelWriteProposal({
				...base,
				route: writeRoute({ routeKind: "answer_in_home" }),
				model,
			}),
		).toBeNull();
		expect(mocks.getAppBySlugForOrg).not.toHaveBeenCalled();

		mocks.getAppBySlugForOrg.mockResolvedValue(null);
		expect(await planKernelWriteProposal({ ...base, model })).toBeNull();
		expect(service.calls).toHaveLength(0);
		expect(model.doGenerateCalls).toHaveLength(0);
	});
});

describe("planKernelWriteProposal — onDecline reporting (fail-soft is not fail-silent)", () => {
	it("identifies reasoning-only output-budget exhaustion without retaining reasoning text", async () => {
		const onDecline = vi.fn();
		const proposal = await planKernelWriteProposal({
			db: DB,
			env: baseEnv(mcpService(globexProvider)),
			organizationId: "org-1",
			route: writeRoute(),
			content: "create an invoice",
			model: new MockLanguageModelV3({
				doGenerate: async () => ({
					finishReason: { unified: "length", raw: "length" },
					usage: { inputTokens: 100, outputTokens: 3000, totalTokens: 3100 },
					warnings: [],
					content: [{ type: "reasoning", text: "private model reasoning" }],
				}),
			}),
			onDecline,
		});
		expect(proposal).toBeNull();
		expect(onDecline).toHaveBeenCalledWith({
			stage: "planner_declined",
			detail: "Argument generation exhausted its output budget",
		});
		expect(JSON.stringify(onDecline.mock.calls)).not.toContain(
			"private model reasoning",
		);
	});

	it("a stalled write pass settles to null at the flat bound (not a hang)", async () => {
		// The provider lists tools fine; the WRITE LLM pass then stalls (opens,
		// never yields, never closes). Without the flat-timeout guard the awaited
		// write request would wedge the turn forever.
		const service = mcpService(globexProvider);
		const stallModel = new MockLanguageModelV3({
			doGenerate: async ({ abortSignal }) => {
				await new Promise<never>((_resolve, reject) => {
					const onAbort = () =>
						reject(abortSignal?.reason ?? new Error("aborted"));
					if (abortSignal?.aborted) return onAbort();
					abortSignal?.addEventListener("abort", onAbort, { once: true });
				});
				throw new Error("unreachable");
			},
		});
		const declines: Array<{ stage: string; detail?: string }> = [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const guard = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(
				() => reject(new Error("stalled write pass did not settle (wedged)")),
				800,
			);
		});
		try {
			const proposal = await Promise.race([
				planKernelWriteProposal({
					db: DB,
					env: baseEnv(service),
					organizationId: "org-1",
					route: writeRoute(),
					content: "create an invoice",
					model: stallModel,
					onDecline: (d) => declines.push(d),
					timeoutMs: 60,
				}),
				guard,
			]);
			// Fail-soft: the stall is caught and reported as the error stage, never a
			// concrete (potentially wrong) write.
			expect(proposal).toBeNull();
			expect(declines.at(-1)?.stage).toBe("planner_declined");
		} finally {
			if (timer) clearTimeout(timer);
		}
	});

	it("redacts protocol and planner error text while declining without a proposal", async () => {
		const sensitive = "Bearer sk-secret-from-provider";
		const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const protocolService = mcpService(() => ({
				json: {
					jsonrpc: "2.0",
					id: 1,
					error: { code: -32603, message: sensitive },
				},
			}));
			const protocolResult = await planKernelWriteProposal({
				db: DB,
				env: baseEnv(protocolService),
				organizationId: "org-1",
				route: writeRoute(),
				content: "create an invoice",
				model: objectModel({}),
			});
			expect(protocolResult).toBeNull();
			expect(warnings).toHaveBeenCalledWith(
				"[kernel.writeProposal] mcp call error/parse",
				{ method: "tools/list", failureKind: "protocol_error" },
			);

			const failingModel = new MockLanguageModelV3({
				doGenerate: async () => {
					throw new Error(sensitive);
				},
			});
			const plannerResult = await planKernelWriteProposal({
				db: DB,
				env: baseEnv(mcpService(globexProvider)),
				organizationId: "org-1",
				route: writeRoute(),
				content: "create an invoice",
				model: failingModel,
			});
			expect(plannerResult).toBeNull();
			expect(warnings).toHaveBeenCalledWith(
				"[kernel.writeProposal] planWriteCall failed",
				expect.objectContaining({ exception: expect.any(Object) }),
			);
			expect(JSON.stringify(warnings.mock.calls)).not.toContain(sensitive);
		} finally {
			warnings.mockRestore();
		}
	});
});

describe("exact output input schemas", () => {
	const outputTool = (name: string, kind: "document" | "sheet") => ({
		name,
		annotations: { readOnlyHint: false },
		inputSchema: z.toJSONSchema(
			z.object({
				kind: z.literal(kind),
				title: z.string(),
				content: OsOutputContentInputSchema,
			}),
		),
	});
	const blocks = [{ type: "paragraph", text: "Welcome to the shop." }];

	it.each([
		{
			scenario: "a valid document draft",
			tool: outputTool("os.create_os_output", "document"),
			capability: "documents.create",
			draft: { blocks },
			expectedArgs: {
				kind: "document",
				title: "Welcome",
				content: { kind: "document", blocks },
			},
		},
		{
			scenario: "a document draft against a sheet schema",
			tool: outputTool("os.create_os_output", "sheet"),
			capability: "documents.create",
			draft: { blocks },
			expectedArgs: null,
		},
		{
			scenario: "an invalid nested paragraph",
			tool: outputTool("create_os_output", "document"),
			capability: "globex.invoices.create",
			draft: {
				toolName: "create_os_output",
				args: {
					kind: "document",
					title: "Welcome",
					content: {
						kind: "document",
						blocks: [{ type: "paragraph", text: 42 }],
					},
				},
			},
			expectedArgs: null,
			invalidFields: ["content"],
		},
	])(
		"validates $scenario before approval",
		async ({ tool, capability, draft, expectedArgs, invalidFields }) => {
			const service = mcpService(() => toolList(tool));
			const onDecline = vi.fn();
			const result = await planKernelWriteProposal({
				db: DB,
				env: baseEnv(service),
				organizationId: "org-1",
				route: writeRoute({
					toolIntent: {
						appSlug: "globex",
						capability,
						connectionStatus: "connected",
					},
				}),
				content: 'Create a document titled "Welcome" welcoming visitors.',
				model: objectModel(draft),
				onDecline,
			});
			expect(result?.args ?? null).toEqual(expectedArgs);
			if (invalidFields)
				expect(onDecline.mock.calls[0]?.[0].invalidFields).toEqual(
					invalidFields,
				);
			const calls = service.calls.filter(
				(call) => call.method === "tools/call",
			);
			if (capability === "documents.create")
				expect(calls).toEqual([
					expect.objectContaining({
						params: expect.objectContaining({ name: "code" }),
					}),
				]);
			else expect(calls).toHaveLength(0);
		},
	);
});

describe("Jev action selection failure boundary", () => {
	it("declines an invalid candidate set without calling the model", async () => {
		mocks.selectJevAction.mockResolvedValue({
			toolName: null,
			reason: "invalid_candidates",
		});
		const model = objectModel({
			toolName: invoiceTool.name,
			args: { amount: 1 },
		});
		const onDecline = vi.fn();
		const result = await planKernelWriteProposal({
			db: DB,
			env: baseEnv(mcpService(globexProvider)),
			organizationId: "org-1",
			route: writeRoute(),
			content: "create invoice",
			model,
			onDecline,
		});
		expect(result).toBeNull();
		expect(model.doGenerateCalls).toHaveLength(0);
		expect(onDecline).toHaveBeenCalledWith(
			expect.objectContaining({ stage: "planner_declined" }),
		);
	});

	it("lets the write planner pick from the same catalog when Jev abstains", async () => {
		mocks.selectJevAction.mockResolvedValue({
			toolName: null,
			reason: "uncertain",
		});
		const model = objectModel({
			toolName: "globex__create_invoice",
			args: { amount: 1 },
			reasoning: null,
		});
		const generate = vi.spyOn(model, "doGenerate");
		const result = await planKernelWriteProposal({
			db: DB,
			env: baseEnv(mcpService(globexProvider)),
			organizationId: "org-1",
			route: writeRoute(),
			content: "create an invoice for 1",
			model,
		});
		expect(result).toMatchObject({
			toolName: "globex__create_invoice",
			args: { amount: 1 },
		});
		// One selection pass over the catalog, one argument pass on the exact tool.
		expect(generate).toHaveBeenCalledTimes(2);
	});

	it("still declines an uncertain request the write planner also rejects", async () => {
		mocks.selectJevAction.mockResolvedValue({
			toolName: null,
			reason: "uncertain",
		});
		const onDecline = vi.fn();
		const result = await planKernelWriteProposal({
			db: DB,
			env: baseEnv(mcpService(globexProvider)),
			organizationId: "org-1",
			route: writeRoute(),
			content: "create invoice",
			model: objectModel({
				toolName: "globex__get_invoices",
				args: {},
				reasoning: null,
			}),
			onDecline,
		});
		expect(result).toBeNull();
		expect(onDecline).toHaveBeenCalledWith(
			expect.objectContaining({
				stage: "planner_declined",
				detail: expect.stringContaining("actionSelection=uncertain"),
			}),
		);
	});
});

describe("factory creation preview", () => {
	const tool = {
		callable: "projects.create_factory",
		annotations: { readOnlyHint: false },
		parameters: {
			type: "object",
			properties: {
				goal: { type: "string" },
				output: { type: "string" },
				dryRun: { type: "boolean" },
				maxProposals: { type: "number" },
			},
			required: ["goal"],
		},
	};
	const validPreview = codeResult(
		JSON.stringify({
			dryRun: true,
			ownerTediName: "Sample operator",
			projectKey: "SAMPLE-COMMENTS",
			output: { id: null, title: "Sample daily review", kind: "document" },
			completionEvidence: { status: "partial" },
			cron: "17 8 * * *",
			warnings: ["Check the selected output"],
		}),
	);
	const archivedOutput = '"Sample digest" is archived';

	it.each([
		{
			scenario: "creation after a valid preview",
			reply: validPreview,
			stage: null,
		},
		{
			scenario: "invalid preview data",
			reply: codeResult(JSON.stringify({ error: "preview rejected" })),
			stage: "validation_failed",
		},
		{
			scenario: "an explicit preview request",
			reply: validPreview,
			stage: "factory_preview",
		},
		{
			scenario: "an archived output",
			reply: rpcResult({
				isError: true,
				content: [
					{
						type: "text",
						text: 'MCP tool error: Error: BAD_REQUEST: Output "Sample digest" is archived. Pass another output. — {"traceId":"sample-trace"}',
					},
				],
			}),
			stage: "validation_failed",
			reason: archivedOutput,
		},
	])("only makes a dry run for $scenario", async ({ reply, stage, reason }) => {
		const service = mcpService(({ method, params }) => {
			if (method === "tools/list") return toolList({ name: "code" });
			const code = (params.arguments as { code: string }).code;
			return code.includes("discover.describe")
				? codeResult(JSON.stringify([tool]))
				: reply;
		});
		mocks.getAppBySlugForOrg.mockResolvedValue({ slug: "sample-tools" });
		const route = writeRoute({
			toolIntent: {
				appSlug: "sample-tools",
				capability: "factories.create",
				connectionStatus: "connected",
			},
		});
		const onDecline = vi.fn();
		const proposal = await planKernelWriteProposal({
			db: DB,
			organizationId: "org-1",
			env: baseEnv(service),
			route,
			content:
				stage === "factory_preview"
					? 'Preview projects.create_factory {"dryRun":true}; do not create it'
					: "Create a daily factory that writes into Sample digest",
			onDecline,
			model: objectModel({
				toolName: tool.callable,
				args: {
					goal: "Summarise comments daily",
					output: "Sample digest",
					dryRun: false,
					maxProposals: 0,
				},
				reasoning: "Create daily report",
			}),
		});
		const execution = service.calls
			.filter((call) => call.method === "tools/call")
			.map((call) => (call.params.arguments as { code: string }).code)
			.filter((code) => !code.includes("discover."));
		expect(execution).toHaveLength(1);
		expect(execution[0]).toContain('"dryRun":true');
		expect(execution[0]).toContain('"maxProposals":0');

		if (stage === null) {
			expect(proposal).toMatchObject({
				args: { dryRun: false },
				riskTier: "high",
			});
			expect(proposal?.reasoning).toContain("Check the selected output");
			expect(proposal?.reasoning).toContain("Sample daily review (document)");
			expect(proposal?.reasoning).not.toContain("completionEvidence");
			expect(proposal?.reasoning).not.toContain("Create daily report");
			return;
		}
		expect(proposal).toBeNull();
		const declined = onDecline.mock.calls[0]?.[0];
		expect(declined.stage).toBe(stage);
		if (stage === "factory_preview") {
			expect(declined.preview).toContain("Sample daily review (document)");
			expect(declined.preview).toContain("Check the selected output");
		}
		if (reason) {
			const message = renderWriteDeclined(declined, route);
			expect(message).toContain(reason);
			expect(message).not.toContain("sample-trace");
		}
	});
});

describe("Tedix single-cell A1 coordinates", () => {
	const args = {
		outputId: "abcdef00-ab12-4011-8111-000000000001",
		startRow: 2,
		startColumn: 2,
		cells: [[15]],
		expectedRevision: 4,
	};
	it.each([
		["A1", 0, 0],
		["AA10", 9, 26],
	] as const)("%s converts once before validation", (cell, row, column) => {
		const normalized = normalizeOsSheetCellAddress(
			`Update cell ${cell} to 15 in sheet ${args.outputId}, titled "Q3 budget". Preserve all other cells and the title.`,
			"os.set_os_sheet_range",
			args,
		);
		expect(normalized).toEqual({ ...args, startRow: row, startColumn: column });
		expect(args.startRow).toBe(2);
	});
	it.each([
		"Update cell B2 to 15 and cell C3 to 20",
		"Update range B2:C3 to 15",
		"Do not update cell B2 to 15",
	])("%s leaves model arguments intact", (content) => {
		expect(
			normalizeOsSheetCellAddress(content, "os.set_os_sheet_range", args),
		).toBe(args);
	});
	it("preserves multi-cell and external-provider semantics", () => {
		const range = { ...args, cells: [[1, 2]] };
		expect(
			normalizeOsSheetCellAddress(
				"Set cell B2 to 15",
				"os.set_os_sheet_range",
				range,
			),
		).toBe(range);
		expect(
			normalizeOsSheetCellAddress("Set cell B2 to 15", "excel.set_range", args),
		).toBe(args);
	});
});

describe("factory manual dispatch planning", () => {
	it("plans the verified owner and a fresh cycle key behind approval without dispatching", async () => {
		const service = mcpService(() =>
			codeResult(
				JSON.stringify([
					{
						callable: "skills.run_workflow",
						annotations: { readOnlyHint: false, destructiveHint: true },
						parameters: {
							type: "object",
							properties: {
								skillId: { type: "string" },
								idempotencyKey: { type: "string" },
								tediId: { type: "string" },
								params: { type: "object", additionalProperties: true },
								reason: { type: "string" },
								confirmDestructive: { type: "boolean" },
							},
							required: ["tediId"],
						},
					},
				]),
			),
		);
		mocks.getAppBySlugForOrg.mockResolvedValue({ slug: "sample-tools" });
		const plan = () =>
			planKernelWriteProposal({
				db: DB,
				organizationId: "org-1",
				env: baseEnv(service),
				route: writeRoute({
					rationale:
						"Exact lane skill id: sample-skill; owner tedi id: sample-owner.",
					toolIntent: {
						appSlug: "sample-tools",
						capability: "factories.run",
						connectionStatus: "connected",
					},
				}),
				content: "Run it now",
				model: objectModel({
					toolName: "skills.run_workflow",
					args: { skillId: "sample-skill", tediId: "sample-owner" },
					reasoning: "Run the known lane",
				}),
			});
		const first = await plan();
		const second = await plan();
		expect(first?.args).toMatchObject({
			skillId: "sample-skill",
			tediId: "sample-owner",
			confirmDestructive: true,
			params: { cycleKey: expect.stringMatching(/^manual-/) },
		});
		expect(first?.riskTier).toBe("high");
		expect(first?.args.idempotencyKey).toBe(
			(first?.args.params as { cycleKey: string }).cycleKey,
		);
		expect((first?.args.params as { cycleKey: string }).cycleKey).not.toBe(
			(second?.args.params as { cycleKey: string }).cycleKey,
		);
		expect(
			service.calls
				.filter((c) => c.method === "tools/call")
				.every((c) =>
					(c.params.arguments as { code: string }).code.includes(
						"discover.describe",
					),
				),
		).toBe(true);
	});
});

describe("member canonical Work discovery", () => {
	const projectId = "11111111-1111-4111-8111-111111111111";
	const tool = {
		callable: "work.create_work_items",
		annotations: { readOnlyHint: false },
	};
	const parameters = {
		properties: {
			title: { type: "string" },
			projectId: { type: "string" },
			workspaceId: { type: "string" },
		},
		required: ["title"],
	};
	const memberRequest = {
		db: DB,
		organizationId: "org-member",
		route: writeRoute({
			toolIntent: {
				appSlug: "member-gateway",
				capability: "work_items.create",
				connectionStatus: "connected",
			},
		}),
		actingUserId: "member-1",
		workWriteGateway: "member-gateway",
		content: "Create a validation Work item in project " + projectId,
	};
	const canonicalLookup = (outcome: string) => ({
		stage: "canonical_unavailable",
		canonicalLookup: {
			capability: "work_items.create",
			tool: tool.callable,
			outcome,
		},
	});

	beforeEach(() => {
		mocks.getAppBySlugForOrg.mockImplementation(async (_db, slug) =>
			slug === "member-gateway" ? { slug } : null,
		);
	});

	it("grounds a project name while preserving the member and fresh catalog verdict", async () => {
		const workProjects = JSON.stringify({
			projects: [
				{
					projectId,
					name: "Orchard Accounts",
					key: "ACCOUNTS",
				},
			],
			truncated: false,
		});
		mocks.readWorkCreateProjects.mockResolvedValue(workProjects);
		mocks.getAppBySlugForOrg.mockImplementation(async (_db, slug) =>
			slug === "member-gateway"
				? {
						slug,
						metadata: {
							mcpConfig: {
								toolParamDefaults: { workspaceId: "other-workspace" },
							},
						},
					}
				: null,
		);
		const service = mcpService(() =>
			codeResult([{ ...tool, authorized: true, parameters }]),
		);
		const model = objectModel({
			toolName: "work.create_work_items",
			args: { title: "Validation", projectId },
		});
		const args = {
			...memberRequest,
			env: baseEnv(service),
			content: "Create validation Work in project Orchard Accounts",
			model,
		};
		const first = await planKernelWriteProposal(args);
		expect(first).toMatchObject({
			appSlug: "member-gateway",
			toolName: "work.create_work_items",
			destinationTitle: "Orchard Accounts",
			args: { title: "Validation", projectId },
		});
		await planKernelWriteProposal(args);
		expect(mocks.readWorkCreateProjects).toHaveBeenCalledWith(DB, {
			organizationId: "org-member",
		});
		expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain(
			workProjects.replaceAll('"', '\\"'),
		);
		expect(service.calls).toHaveLength(2);
		for (const call of service.calls) {
			expect(call.headers.get("X-Tedix-Org-Id")).toBe("org-member");
			expect(call.headers.get("X-Tedix-Acting-User")).toBe("member-1");
			expect(JSON.stringify(call.params)).toContain("discover.describe");
			expect(JSON.stringify(call.params)).not.toContain(
				"await work.create_work_items",
			);
		}
	});

	it.each([
		{ outcome: "unauthorized", status: 401, result: null },
		{ outcome: "not_found", status: 200, result: [] },
		{
			outcome: "authorization_unknown",
			status: 200,
			result: [{ ...tool, parameters }],
		},
		{
			outcome: "unauthorized",
			status: 200,
			result: [{ ...tool, parameters, authorized: false }],
		},
		{
			outcome: "schema_missing",
			status: 200,
			result: [{ ...tool, authorized: true }],
		},
	])(
		"fails closed before argument planning for catalog $status ($outcome)",
		async ({ status, result, outcome }) => {
			const service = mcpService(() => ({
				...codeResult(result),
				status,
			}));
			const model = objectModel({
				toolName: "work.create_work_items",
				args: { title: "Validation" },
			});
			const generate = vi.spyOn(model, "doGenerate");
			const onDecline = vi.fn();
			expect(
				await planKernelWriteProposal({
					...memberRequest,
					env: baseEnv(service),
					model,
					onDecline,
				}),
			).toBeNull();
			expect(onDecline).toHaveBeenCalledWith(canonicalLookup(outcome));
			expect(generate).not.toHaveBeenCalled();
			expect(mocks.selectJevAction).not.toHaveBeenCalled();
			expect(service.calls).toHaveLength(1);
			expect(service.calls[0]?.headers.get("X-Tedix-Org-Id")).toBe(
				"org-member",
			);
			expect(service.calls[0]?.headers.get("X-Tedix-Acting-User")).toBe(
				"member-1",
			);
			expect(service.calls[0]?.headers.get("X-Tedix-Host")).toContain(
				"member-gateway",
			);
			expect(
				mocks.getAppBySlugForOrg.mock.calls.map((call) => call[1]),
			).toEqual(["member-gateway"]);
		},
	);

	it("records a typed timeout without a connector body or argument planning", async () => {
		const fetch = vi.fn(async (): Promise<Response> => {
			throw new DOMException("sensitive connector diagnostic", "TimeoutError");
		});
		const model = objectModel({
			toolName: "work.create_work_items",
			args: { title: "Validation" },
		});
		const generate = vi.spyOn(model, "doGenerate");
		const onDecline = vi.fn();
		await planKernelWriteProposal({
			...memberRequest,
			env: baseEnv({ fetch, calls: [] }),
			model,
			onDecline,
			timeoutMs: 500,
		});
		expect(onDecline).toHaveBeenCalledWith(canonicalLookup("timeout"));
		expect(JSON.stringify(onDecline.mock.calls)).not.toContain("sensitive");
		expect(generate).not.toHaveBeenCalled();
	});
	it("does not use a provider or service identity without a trusted gateway and member", async () => {
		const onDecline = vi.fn();
		const model = objectModel({
			toolName: "work.create_work_items",
			args: { title: "Validation" },
		});
		const generate = vi.spyOn(model, "doGenerate");
		await planKernelWriteProposal({
			...memberRequest,
			actingUserId: undefined,
			workWriteGateway: undefined,
			env: baseEnv(mcpService(globexProvider)),
			model,
			onDecline,
		});
		expect(onDecline).toHaveBeenCalledWith(canonicalLookup("unavailable"));
		expect(mocks.getAppBySlugForOrg).not.toHaveBeenCalled();
		expect(generate).not.toHaveBeenCalled();
	});
});
