import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import { describe, expect, it } from "vite-plus/test";
import { MCP_LIST_MAX_PAGES } from "@tedix/mcp-shared/bounded-list";
import {
	executeApprovedKernelWrite,
	executeApprovedOwnerToolCall,
	type HomeToolWritePayload,
	parseHomeToolWritePayload,
	resolveReplayCatalogEntry,
	type WriteExecutorEnv,
} from "./write-executor";

/** Approved-write executor tests; `MCP_SERVICE.fetch` stands in for the provider. */

interface RecordedCall {
	url: string;
	headers: Headers;
	method: string;
	params: Record<string, unknown>;
}

/**
 * A 2026-07-28 server echoes the request id, stamps `resultType` on every
 * result, adds SEP-2549 freshness hints to list results, gives every listed
 * tool an object inputSchema and every tool result a content array; the fixtures
 * state only the payload that matters.
 */
function modernReply(
	body: { id?: unknown; method: string },
	result: Record<string, unknown>,
) {
	return {
		jsonrpc: "2.0",
		id: body.id,
		result: {
			resultType: "complete",
			...(body.method === "tools/list"
				? { ttlMs: 0, cacheScope: "private" }
				: { content: [] }),
			...result,
			...(Array.isArray(result.tools)
				? {
						tools: result.tools.map((tool: { inputSchema?: object }) => ({
							...tool,
							inputSchema: { type: "object", ...tool.inputSchema },
						})),
					}
				: {}),
		},
	};
}

/** The request `_meta` envelope the SDK client binds for Home's calls. */
const HOME_REQUEST_META = {
	"io.modelcontextprotocol/protocolVersion": MCP_MODERN_PROTOCOL_VERSION,
	"io.modelcontextprotocol/clientInfo": {
		name: "tedix-home",
		version: "1.0.0",
	},
	"io.modelcontextprotocol/clientCapabilities": {},
};

function mcpService(
	handler: (body: { method: string; params: Record<string, unknown> }) => {
		status?: number;
		result: Record<string, unknown>;
	},
) {
	const calls: RecordedCall[] = [];
	return {
		calls,
		fetch: async (input: string, init?: RequestInit) => {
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
				url: input,
				headers,
				method: body.method,
				params: body.params,
			});
			const { status = 200, result } = handler(body);
			return new Response(JSON.stringify(modernReply(body, result)), {
				status,
				headers: { "content-type": "application/json" },
			});
		},
	};
}

/** A gateway whose catalog lists `tools` and whose calls all return `call`. */
function listing(
	tools: Record<string, unknown>[],
	call: Record<string, unknown> = { structuredContent: { ok: true } },
) {
	return mcpService((body) => ({
		result: body.method === "tools/list" ? { tools } : call,
	}));
}

function payload(
	overrides: Partial<HomeToolWritePayload> = {},
): HomeToolWritePayload {
	return {
		kind: "home_tool_write",
		appSlug: "globex-tedix",
		toolName: "globex__create_invoice",
		args: { amount: 100, customerName: "ACME" },
		organizationId: "org-1",
		homeRunId: "run-1",
		conversationId: "home:main",
		initiatedByUserId: "user-123",
		...overrides,
	};
}

function env(
	service: ReturnType<typeof mcpService>,
	overrides: Partial<WriteExecutorEnv> = {},
): WriteExecutorEnv {
	return {
		MCP_SERVICE: service,
		MCP_URL: "https://mcp.tedix.dev",
		PLATFORM_SERVICE_TOKEN: "svc-token",
		...overrides,
	};
}

const INVOICE_TOOL = {
	name: "globex__create_invoice",
	annotations: { destructiveHint: true },
};
const LISTED = { result: { tools: [INVOICE_TOOL] } };

describe("parseHomeToolWritePayload", () => {
	it("verifies a Home write with a distinct authorized read before rendering success", async () => {
		const service = mcpService((body) => ({
			result:
				body.method === "tools/list"
					? {
							tools: [
								{
									name: "os__create_os_output",
									annotations: { readOnlyHint: false },
								},
								{
									name: "os__get_os_output",
									annotations: { readOnlyHint: true },
								},
							],
						}
					: {
							structuredContent: {
								output: {
									id: "scratch-output",
									status:
										body.params.name === "os__get_os_output"
											? "archived"
											: "active",
								},
							},
						},
		}));
		const result = await executeApprovedKernelWrite({
			env: env(service, { OS_URL: "https://os.example.test" }),
			payload: payload({ toolName: "os__create_os_output", args: {} }),
		});
		expect(result).toMatchObject({
			ok: true,
			data: {
				actionReceipt: {
					verified: true,
					state: "archived",
					url: "https://os.example.test/outputs/scratch-output",
					actor: "kernel on behalf of user:user-123",
				},
			},
		});
		expect(
			service.calls
				.filter((call) => call.method === "tools/call")
				.map((call) => call.params.name),
		).toEqual(["os__create_os_output", "os__get_os_output"]);
	});

	it("keeps a Work-item batch and refuses one on any other tool", () => {
		const batch = { ...payload(), additionalArgs: [{ title: "B" }] };
		expect(
			parseHomeToolWritePayload({
				...batch,
				toolName: "work.create_work_items",
			})?.additionalArgs,
		).toEqual([{ title: "B" }]);
		expect(
			parseHomeToolWritePayload({ ...batch, toolName: "os.rename_os_output" }),
		).toBeNull();
	});

	it("rejects other kinds and non-object args", () => {
		expect(parseHomeToolWritePayload(null)).toBeNull();
		expect(
			parseHomeToolWritePayload({ ...payload(), kind: "workstation.attach" }),
		).toBeNull();
		expect(parseHomeToolWritePayload({ ...payload(), args: [1] })).toBeNull();
	});
});

describe("executeApprovedKernelWrite", () => {
	it("rechecks the live declared class before executing a delegated approval", async () => {
		for (const riskTier of ["bounded_write", "high_impact_write"]) {
			const stored = payload();
			const service = listing([
				{
					name: stored.toolName,
					_meta: {
						"com.tedix/policy": {
							declared: true,
							writeCapability: "write",
							riskTier,
							blastRadius: "tenant",
						},
					},
				},
			]);
			const result = await executeApprovedKernelWrite({
				env: env(service),
				payload: stored,
				delegatedApproval: true,
			});
			expect(result.ok).toBe(riskTier === "bounded_write");
			expect(
				service.calls.filter((call) => call.method === "tools/call"),
			).toHaveLength(riskTier === "bounded_write" ? 1 : 0);
		}
	});

	it.each([
		["work.respond_work_interaction", "approver-sub", null],
		["work__respond_work_interaction", "approver-sub", null],
		["projects.create_factory", null, "sample-approval"],
		["globex__create_invoice", null, null],
	])(
		"forwards approval authority only for its own tool (%s)",
		async (toolName, responder, factory) => {
			const service = listing([{ name: toolName }]);
			const result = await executeApprovedKernelWrite({
				env: env(service),
				payload: payload({ toolName }),
				approvalRequestId: "sample-approval",
				approvedWorkResponderUserId: "approver-sub",
			});
			expect(result.ok).toBe(true);
			const [list, call] = service.calls;
			for (const header of [
				"X-Tedix-Approved-Work-Responder",
				"X-Tedix-Approved-Factory-Request",
			])
				expect(list?.headers.get(header)).toBeNull();
			expect(call?.headers.get("X-Tedix-Approved-Work-Responder")).toBe(
				responder,
			);
			expect(call?.headers.get("X-Tedix-Approved-Factory-Request")).toBe(
				factory,
			);
			expect(call?.headers.get("X-Tedix-Acting-User")).toBe("user-123");
		},
	);

	it("executes the stored call once with the acting user, even when the result carries a null error", async () => {
		const service = listing([INVOICE_TOOL], {
			structuredContent: { id: "INV-1", error: null },
		});
		const result = await executeApprovedKernelWrite({
			env: env(service),
			payload: payload(),
		});

		expect(result).toMatchObject({
			ok: true,
			data: {
				id: "INV-1",
				error: null,
				actionReceipt: {
					verified: false,
					actor: "kernel on behalf of user:user-123",
				},
			},
		});
		expect(service.calls.map((c) => c.method)).toEqual([
			"tools/list",
			"tools/call",
		]);
		const call = service.calls[1];
		expect(call?.headers.get("X-Tedix-Host")).toBe(
			"globex-tedix.mcp.tedix.dev",
		);
		expect(call?.headers.get("X-Tedix-Org-Id")).toBe("org-1");
		expect(call?.headers.get("X-Tedix-Acting-User")).toBe("user-123");
		for (const c of service.calls) {
			expect(c.headers.get("X-Tedix-Kernel")).toBe("true");
		}
		expect(call?.params).toEqual({
			_meta: HOME_REQUEST_META,
			name: "globex__create_invoice",
			arguments: { amount: 100, customerName: "ACME" },
		});
	});

	it.each([undefined, "sample-approval"])(
		"falls back to the tenant credential when the personal one is missing (approval %s)",
		async (approvalRequestId) => {
			let toolCallIndex = 0;
			const service = mcpService((body) => {
				if (body.method === "tools/list") return LISTED;
				toolCallIndex += 1;
				if (toolCallIndex === 1) {
					return {
						result: {
							isError: true,
							content: [
								{ type: "text", text: "Connection credential not found" },
							],
							_meta: { "tedix/credentialMissing": true },
						},
					};
				}
				return {
					result: { structuredContent: { id: "INV-2" }, isError: false },
				};
			});

			const result = await executeApprovedKernelWrite({
				env: env(service),
				payload: payload(),
				...(approvalRequestId ? { approvalRequestId } : {}),
			});
			expect(result).toMatchObject({
				ok: true,
				data: { id: "INV-2" },
			});
			const toolCalls = service.calls.filter((c) => c.method === "tools/call");
			expect(toolCalls).toHaveLength(2);
			expect(toolCalls[0]?.headers.get("X-Tedix-Acting-User")).toBe("user-123");
			expect(toolCalls[1]?.headers.get("X-Tedix-Acting-User")).toBeNull();
			// The tenant retry names the approval's member only when one exists.
			expect(
				toolCalls[0]?.headers.get("X-Tedix-Approved-Home-User"),
			).toBeNull();
			expect(toolCalls[1]?.headers.get("X-Tedix-Approved-Home-User")).toBe(
				approvalRequestId ? "user-123" : null,
			);
		},
	);

	it("does not rerun on the tenant credential after a provider error", async () => {
		const providerError =
			"Customer is not connected. " + "details ".repeat(100);
		const service = listing([INVOICE_TOOL], {
			isError: true,
			content: [{ type: "text", text: providerError }],
		});

		const result = await executeApprovedKernelWrite({
			env: env(service),
			payload: payload(),
			approvalRequestId: "sample-approval",
		});

		expect(result).toMatchObject({
			ok: false,
			error: expect.stringContaining("Customer is not connected."),
		});
		if (!result.ok) expect(result.error.length).toBeLessThanOrEqual(301);
		expect(service.calls.filter((c) => c.method === "tools/call")).toHaveLength(
			1,
		);
	});

	it.each([
		{
			label: "names the approver on the tenant credential",
			payload: { initiatedByUserId: null },
			approvalRequestId: "sample-approval",
			approvedByUserId: "approver-1",
			expected: "approver-1",
		},
		{
			label: "names nobody without an approval receipt",
			payload: { initiatedByUserId: null },
			approvedByUserId: "approver-1",
			expected: null,
		},
		{
			label: "keeps the initiator's receipt when one asked for the write",
			payload: {},
			approvalRequestId: "sample-approval",
			approvedByUserId: "approver-1",
			expected: null,
		},
	])(
		"an agent-started approved write $label",
		async ({
			payload: overrides,
			approvalRequestId,
			approvedByUserId,
			expected,
		}) => {
			const service = listing([INVOICE_TOOL], {
				structuredContent: { id: "INV-3" },
			});
			const result = await executeApprovedKernelWrite({
				env: env(service),
				payload: payload(overrides),
				...(approvalRequestId ? { approvalRequestId } : {}),
				approvedByUserId,
			});
			expect(result).toMatchObject({ ok: true });
			const toolCalls = service.calls.filter((c) => c.method === "tools/call");
			expect(toolCalls).toHaveLength(1);
			// The approver never becomes the acting user: no personal credential.
			expect(toolCalls[0]?.headers.get("X-Tedix-Acting-User")).toBe(
				overrides.initiatedByUserId === null ? null : "user-123",
			);
			expect(toolCalls[0]?.headers.get("X-Tedix-Approved-Home-User")).toBe(
				expected,
			);
		},
	);

	it.each(["approved", "denied", "read-only", "missing", "transport"])(
		"executes the stored write through a fresh descriptor (%s)",
		async (scenario) => {
			const service = mcpService((body) => {
				const code = String(
					(body.params.arguments as { code?: string } | undefined)?.code,
				);
				if (body.params.name === "code" && code.includes("discover.describe"))
					return {
						result: {
							structuredContent: {
								callable:
									scenario === "missing"
										? "work.another_write"
										: "work.create_work_items",
								annotations: { readOnlyHint: scenario === "read-only" },
								native: {
									name: "create_work_items",
									toolRowId: "configured-row",
									endpoint: "workItems/create",
									eligible: true,
									authorized: scenario !== "denied",
									schemaFreshness: {
										source: "rpc",
										sourceRef: "workItems/create",
										sourceHash: "schema-hash",
										syncedAt: "2026-10-01T00:00:00Z",
									},
								},
							},
						},
					};
				if (scenario === "transport") return { status: 503, result: {} };
				return { result: { structuredContent: { id: "WI-1" } } };
			});
			const result = await executeApprovedKernelWrite({
				env: env(service),
				...(scenario === "approved"
					? { approvalRequestId: "sample-approval" }
					: {}),
				payload: payload({
					toolName: "work.create_work_items",
					args: { title: "Stored arguments" },
					transport: "codemode",
				}),
			});
			expect(result.ok).toBe(["approved", "denied"].includes(scenario));
			const writes = service.calls.filter(
				(call) => call.params.name === "create_work_items",
			);
			if (["read-only", "missing"].includes(scenario))
				expect(service.calls).toHaveLength(1);
			else if (scenario === "denied") {
				expect(writes).toHaveLength(0);
				expect(service.calls[1]?.params).toMatchObject({
					name: "code",
					arguments: {
						code: 'async () => await work.create_work_items({"title":"Stored arguments"})',
					},
				});
			} else {
				expect(writes).toHaveLength(1);
				expect(writes[0]?.params.arguments).toEqual({
					title: "Stored arguments",
				});
				if (scenario === "approved") {
					expect(service.calls[0]?.params._meta).not.toHaveProperty(
						"com.tedix/homeApprovalRequestId",
					);
					expect(writes[0]?.params._meta).toMatchObject({
						"com.tedix/homeApprovalRequestId": "sample-approval",
						"com.tedix/homeApprovalToolName": "work.create_work_items",
					});
				}
			}
			for (const call of service.calls)
				expect(call.headers.get("X-Tedix-Acting-User")).toBe("user-123");
		},
	);

	it("creates each Work item of an approved batch as its own call", async () => {
		const created: string[] = [];
		const service = mcpService((body) => {
			const code = String(
				(body.params as { arguments?: { code?: string } })?.arguments?.code,
			);
			if (code.includes("discover.describe"))
				return {
					result: {
						structuredContent: { callable: "work.create_work_items" },
					},
				};
			if (code.includes("create_work_items")) created.push(code);
			return {
				result: {
					structuredContent: {
						executionId: `exec-${created.length}`,
						result: { id: `WI-${created.length}` },
					},
				},
			};
		});
		const result = await executeApprovedKernelWrite({
			env: env(service),
			payload: payload({
				appSlug: "tedix-unified",
				toolName: "work.create_work_items",
				args: { title: "First" },
				additionalArgs: [{ title: "Second" }],
				transport: "codemode",
			}),
		});
		expect(created).toEqual([
			'async () => await work.create_work_items({"title":"First"})',
			'async () => await work.create_work_items({"title":"Second"})',
		]);
		expect(result).toMatchObject({
			ok: true,
			data: { id: "WI-1", batch: [{ id: "WI-2" }] },
		});
	});

	it.each([
		{ isError: true, content: [{ type: "text", text: "Write refused" }] },
		{
			structuredContent: {
				executionId: "exec-1",
				result: { ok: false, error: "Write refused" },
			},
		},
		{
			structuredContent: {
				executionId: "exec-1",
				result: { success: false, message: "Write refused" },
				failures: [{ tool: "work.create_work_items", error: "Write refused" }],
			},
		},
	])(
		"reports Code Mode failure without rerunning the write (%j)",
		async (failure) => {
			const service = mcpService((body) => ({
				result: String(
					(body.params.arguments as { code: string }).code,
				).includes("discover.describe")
					? { structuredContent: { callable: "work.create_work_items" } }
					: failure,
			}));
			const result = await executeApprovedKernelWrite({
				env: env(service),
				payload: payload({
					toolName: "work.create_work_items",
					args: { title: "Stored arguments" },
					transport: "codemode",
				}),
			});

			expect(result).toEqual({ ok: false, error: "Write refused" });
			expect(service.calls).toHaveLength(2);
		},
	);

	it("fails a direct write whose HTTP-200 result carries only an error", async () => {
		const service = listing([INVOICE_TOOL], {
			structuredContent: { error: "Invoice locked" },
		});
		const result = await executeApprovedKernelWrite({
			env: env(service),
			payload: payload({ initiatedByUserId: null }),
		});
		expect(result).toEqual({ ok: false, error: "Invoice locked" });
	});

	it("aborts (no tools/call) when the stored tool no longer exists upstream", async () => {
		const service = listing([{ name: "globex__something_else" }], {});
		const result = await executeApprovedKernelWrite({
			env: env(service),
			payload: payload(),
		});
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("no longer available");
		expect(service.calls.map((c) => c.method)).toEqual(["tools/list"]);
	});

	it("reports a tool unverified — not missing — when the catalog hits the page bound", async () => {
		let page = 0;
		const service = mcpService((body) => {
			if (body.method !== "tools/list") return { result: {} };
			page += 1;
			return {
				result: {
					tools: [{ name: `globex__filler_${page}` }],
					nextCursor: `page-${page}`,
				},
			};
		});
		const result = await executeApprovedKernelWrite({
			env: env(service),
			payload: payload(),
		});
		expect(result).toMatchObject({
			ok: false,
			error: expect.stringContaining("could not be verified"),
		});
		expect(JSON.stringify(result)).not.toContain("no longer available");
		expect(page).toBe(MCP_LIST_MAX_PAGES);
		expect(service.calls.every((call) => call.method === "tools/list")).toBe(
			true,
		);
	});
});

describe("edited write live validation", () => {
	const approverEdits = {
		editedBy: "approver",
		editedAt: "2026-10-21T10:00:00.000Z",
		changes: [{ field: "customerName", before: "Draft", after: "ACME" }],
	};
	const schema = {
		type: "object",
		properties: {
			amount: { type: "number", maximum: 200 },
			customerName: { type: "string", minLength: 2 },
		},
		required: ["amount", "customerName"],
		additionalProperties: false,
	};

	it.each(["direct", "codemode"] as const)(
		"refuses stale args against the live %s schema",
		async (transport) => {
			const service = mcpService((body) => ({
				result:
					body.method === "tools/list"
						? {
								tools: [
									{ name: "globex__create_invoice", inputSchema: schema },
								],
							}
						: {
								structuredContent: [
									{ callable: "globex.create_invoice", parameters: schema },
								],
							},
			}));
			const result = await executeApprovedKernelWrite({
				env: env(service),
				payload: payload({
					transport,
					toolName:
						transport === "direct"
							? "globex__create_invoice"
							: "globex.create_invoice",
					args: { amount: 300, customerName: "ACME" },
					approverEdits,
				}),
			});
			expect(result).toMatchObject({
				ok: false,
				error: expect.stringContaining("live tool schema"),
			});
			expect(service.calls).toHaveLength(1);
		},
	);

	it("fails closed when the live schema cannot be validated", async () => {
		const service = listing([
			{
				name: "globex__create_invoice",
				inputSchema: {
					...schema,
					dependentRequired: { customerName: ["amount"] },
				},
			},
		]);
		const result = await executeApprovedKernelWrite({
			env: env(service),
			payload: payload({ approverEdits }),
		});
		expect(result).toMatchObject({
			ok: false,
			error: expect.stringContaining(
				"could not be validated against the live tool schema",
			),
		});
		expect(service.calls).toHaveLength(1);
	});

	it("preserves the edit audit marker when parsing stored payloads", () => {
		expect(parseHomeToolWritePayload(payload({ approverEdits }))).toMatchObject(
			{ approverEdits },
		);
	});

	it("refuses destination edits from older pending cards unless the live tool explicitly permits them", async () => {
		const changed = {
			...approverEdits,
			changes: [{ field: "accountId", before: "a", after: "b" }],
		};
		for (const explicit of [false, true]) {
			const service = listing([
				{
					name: "globex__create_invoice",
					inputSchema: {
						type: "object",
						properties: { accountId: { type: "string" } },
						required: ["accountId"],
					},
					...(explicit
						? {
								_meta: {
									"com.tedix/policy": { approvalEditableFields: ["accountId"] },
								},
							}
						: {}),
				},
			]);
			const result = await executeApprovedKernelWrite({
				env: env(service),
				payload: payload({ args: { accountId: "b" }, approverEdits: changed }),
			});
			expect(result.ok).toBe(explicit);
			expect(service.calls).toHaveLength(explicit ? 2 : 1);
		}
	});
});

/**
 * Owner tool approval replay. A programmatic caller's `tools/list` on a Code
 * Mode gateway is the compact surface, so the stored native tool is found
 * through the gateway's own catalog and matched by its wire name across the
 * three ways a tool reaches an organization gateway.
 */
describe("approved owner tool call replay", () => {
	function codeModeGateway(
		entries: unknown[],
		onCall: () => Record<string, unknown>,
	) {
		return mcpService((body) => {
			if (body.method === "tools/list")
				return {
					result: {
						tools: [
							{ name: "code", inputSchema: { type: "object" } },
							{ name: "ask", inputSchema: { type: "object" } },
						],
					},
				};
			const code = String(
				(body.params as { arguments?: { code?: string } })?.arguments?.code ??
					"",
			);
			if (body.params.name === "code" && code.includes("discover.search"))
				return {
					result: {
						structuredContent: {
							executionId: "exec-lookup",
							result: JSON.stringify(entries),
						},
					},
				};
			return { result: onCall() };
		});
	}

	const owner = (overrides: Record<string, unknown> = {}) => ({
		appSlug: "example-unified",
		toolId: "tedix__delete_descope_aih_mcp_client",
		args: {},
		organizationId: "org-1",
		initiatedByUserId: "owner-1",
		...overrides,
	});

	const liveEntry = {
		callable: "descope.delete_descope_aih_mcp_client",
		annotations: { readOnlyHint: false, destructiveHint: true },
		native: {
			name: "tedix__delete_descope_aih_mcp_client",
			toolRowId: "row-1",
			endpoint: "descopeAih/deleteMcpClient",
			eligible: false,
			authorized: true,
			schemaFreshness: {
				source: "orpc",
				sourceRef: "descopeAih/deleteMcpClient",
				sourceHash: null,
				syncedAt: null,
			},
		},
	};

	it("finds a native tool the compact tools/list hides and calls it by its wire name with the receipt", async () => {
		const service = codeModeGateway([liveEntry], () => ({
			structuredContent: { success: true, id: "TPA-1" },
		}));
		const result = await executeApprovedOwnerToolCall({
			env: env(service),
			payload: owner({
				args: { id: "TPA-1", mcpServerId: "RS-1", confirmDestructive: true },
			}),
			approvalRequestId: "approval-1",
		});
		expect(result).toEqual({ ok: true, data: { success: true, id: "TPA-1" } });
		const call = service.calls.at(-1)!;
		expect(call.params).toEqual({
			_meta: {
				...HOME_REQUEST_META,
				"com.tedix/approvalRequestId": "approval-1",
			},
			name: "tedix__delete_descope_aih_mcp_client",
			arguments: { id: "TPA-1", mcpServerId: "RS-1", confirmDestructive: true },
		});
		expect(call.headers.get("X-Tedix-Acting-User")).toBe("owner-1");
	});

	it.each([false, true])(
		"replays a connected tool with only the verified admin grant: %s",
		async (admin) => {
			const service = codeModeGateway(
				[
					{
						callable: "notion.notion_update_page",
						annotations: { readOnlyHint: false },
						wire: { name: "notion-tedix__notion-update-page" },
						_meta: {
							"com.tedix/connectedTool": {
								providerId: "notion",
								toolName: "notion-update-page",
							},
						},
					},
				],
				() => ({ structuredContent: { success: true } }),
			);
			const result = await executeApprovedOwnerToolCall({
				env: env(service),
				payload: owner({
					toolId: "example_unified_notion__notion-update-page",
					target: {
						transport: "mcp",
						providerId: "notion",
						mcpToolName: "notion-update-page",
					},
					args: { page_id: "page-1", command: "insert_content" },
					initiatedByUserId: "approver-1",
					approvalRequesterUserId: "owner-1",
				}),
				approvalRequestId: "approval-1",
				verifiedConnectionExecute: true,
				verifiedConnectionAdmin: admin,
			});
			expect(result).toEqual({ ok: true, data: { success: true } });
			const call = service.calls.at(-1);
			expect(call?.params).toMatchObject({
				name: "notion-tedix__notion-update-page",
				arguments: { page_id: "page-1", command: "insert_content" },
				_meta: {
					"com.tedix/approvalRequestId": "approval-1",
					"com.tedix/approvalRequesterUserId": "owner-1",
				},
			});
			expect(call?.headers.get("X-Tedix-Acting-User")).toBe("approver-1");
			expect(call?.headers.get("X-Tedix-Tedi-Scopes")).toBe(
				admin ? "connections.execute connections.admin" : "connections.execute",
			);
		},
	);

	it("replays an approved CMS menu call with the approving human bearer", async () => {
		const service = listing([
			{
				name: "cms_landing__menu_set_items",
				annotations: { readOnlyHint: false },
			},
		]);
		const result = await executeApprovedOwnerToolCall({
			env: env(service),
			approvalRequestId: "approved-menu",
			verifiedConnectionExecute: true,
			verifiedHumanBearerToken: "human.jwt.token",
			payload: {
				appSlug: "example-unified",
				toolId: "cms_landing__menu_set_items",
				target: {
					transport: "mcp",
					mcpServerUrl: "https://builder.tedix.dev/mcp",
					mcpToolName: "menu_set_items",
				},
				args: { name: "main", items: [] },
				organizationId: "org-1",
				initiatedByUserId: "approver-1",
				approvalRequesterUserId: "requester-1",
			},
		});
		expect(result).toMatchObject({ ok: true });
		const call = service.calls.at(-1)!;
		expect(call.headers.get("X-Forwarded-Authorization")).toBe(
			"Bearer human.jwt.token",
		);
		expect(call.headers.get("X-Tedix-Acting-User")).toBe("approver-1");
		expect(call.params).toMatchObject({
			name: "cms_landing__menu_set_items",
			arguments: { name: "main", items: [] },
			_meta: { "com.tedix/approvalRequestId": "approved-menu" },
		});
	});

	it("looks up a renamed RPC tool and dispatches the stored call once", async () => {
		let lookups = 0;
		const renamed = {
			callable: "projects.update_projects",
			wire: { name: "tedix__update_projects", endpoint: "projects/update" },
			annotations: { readOnlyHint: false },
		};
		const service = mcpService((body) => {
			if (body.method === "tools/list")
				return { result: { tools: [{ name: "code" }] } };
			if (body.params.name !== "code")
				return { result: { structuredContent: { success: true } } };
			lookups++;
			return {
				result: {
					structuredContent: {
						executionId: "rename-lookup",
						result: JSON.stringify(lookups === 1 ? [] : [renamed]),
					},
				},
			};
		});
		const result = await executeApprovedOwnerToolCall({
			env: env(service),
			approvalRequestId: "approved-rename",
			payload: owner({
				toolId: "cto__update_project",
				target: { transport: "rpc", endpoint: "projects/update" },
				args: { id: "project-1", name: "Approved name" },
			}),
		});
		expect(result).toMatchObject({ ok: true });
		expect(lookups).toBe(2);
		expect(
			service.calls
				.filter((c) => c.method === "tools/call" && c.params.name !== "code")
				.map((c) => c.params),
		).toEqual([
			expect.objectContaining({
				name: "tedix__update_projects",
				arguments: { id: "project-1", name: "Approved name" },
				_meta: expect.objectContaining({
					"com.tedix/approvalRequestId": "approved-rename",
				}),
			}),
		]);
	});

	it("resolves a renamed native tool only at the approved RPC endpoint", () => {
		const current = {
			wire: { name: "tedix__update_projects", endpoint: "projects/update" },
		};
		const target = { transport: "rpc", endpoint: "projects/update" };
		expect(
			resolveReplayCatalogEntry([current], "cto__update_project", {
				...target,
				endpoint: "projects/delete",
			}),
		).toBeUndefined();
		expect(
			resolveReplayCatalogEntry(
				[
					current,
					{ ...current, wire: { ...current.wire, name: "other__update" } },
				],
				"cto__update_project",
				target,
			),
		).toBeUndefined();
	});
	it("refuses ambiguous connected tool bindings", () => {
		const entry = {
			wire: { name: "notion-tedix__notion-update-page", endpoint: null },
			_meta: {
				"com.tedix/connectedTool": {
					providerId: "notion",
					toolName: "notion-update-page",
				},
			},
		};
		const target = {
			transport: "mcp",
			providerId: "notion",
			mcpToolName: "notion-update-page",
		};
		expect(
			resolveReplayCatalogEntry(
				[
					entry,
					{
						...entry,
						wire: { ...entry.wire, name: "other__notion-update-page" },
					},
				],
				"tedix_unified_notion__notion-update-page",
				target,
			),
		).toBeUndefined();
		expect(
			resolveReplayCatalogEntry(
				[entry],
				"tedix_unified_notion__notion-update-page",
				{ ...target, providerId: "other" },
			),
		).toBeUndefined();
	});

	it.each([true, false])(
		"defers only a structured gateway rate refusal: %s",
		async (structured) => {
			const service = codeModeGateway([liveEntry], () => ({
				isError: true,
				content: [
					{
						type: "text",
						text: "Tool rate limit exceeded. No side effect was executed.",
					},
				],
				...(structured
					? {
							_meta: {
								"com.tedix/security": {
									denialReason: "tool_rate_limited",
									rateLimit: { retryAfterSeconds: 60 },
								},
							},
						}
					: {}),
			}));
			const result = await executeApprovedOwnerToolCall({
				env: env(service),
				payload: owner(),
				approvalRequestId: "approval-1",
			});
			expect(result.ok).toBe(false);
			expect(result).toHaveProperty("retryable", true);
			if (structured)
				expect(result).toHaveProperty("rateLimitRetryAfterSeconds", 60);
			else expect(result).not.toHaveProperty("rateLimitRetryAfterSeconds");
		},
	);
	it("keeps a target refusal final", async () => {
		const service = codeModeGateway([liveEntry], () => ({
			isError: true,
			content: [{ type: "text", text: "insufficient_scope: platform:admin" }],
		}));
		const result = await executeApprovedOwnerToolCall({
			env: env(service),
			payload: owner(),
			approvalRequestId: "approval-1",
		});
		expect(result).toEqual({
			ok: false,
			error: "insufficient_scope: platform:admin",
		});
	});

	it("replays an explicitly approved fetch with its original run binding", async () => {
		const binding = {
			runRef: { kind: "kernel_run", id: "run-1" },
			latchedAt: "2026-11-01T00:00:00Z",
			url: "https://example.com/page",
			configHash: "hash",
		};
		const service = listing([
			{ name: "web__fetch_page", annotations: { readOnlyHint: true } },
		]);
		const result = await executeApprovedOwnerToolCall({
			env: env(service),
			payload: {
				appSlug: "web",
				toolId: "web__fetch_page",
				target: { transport: "external", sensitiveDataEgress: binding },
				args: {},
				organizationId: "org-1",
				initiatedByUserId: "owner-1",
			},
			approvalRequestId: "approval-1",
		});
		expect(result).toMatchObject({ ok: true });
		expect(service.calls.at(-1)?.params.name).toBe("web__fetch_page");
		expect(service.calls.at(-1)!.params._meta).toMatchObject({
			"com.tedix/approvalRequestId": "approval-1",
			"com.tedix/sensitiveDataEgress": binding,
		});
	});
});

describe("approved-write catalog versions", () => {
	it("reuses a complete catalog only after a live version match, then rejects changed write policy", async () => {
		let version = "v1";
		const service = mcpService((body) => {
			if (body.method !== "tools/list")
				return { result: { structuredContent: { id: "invoice-1" } } };
			const unchanged =
				body.params._meta &&
				(body.params._meta as Record<string, unknown>)[
					"com.tedix/catalogVersion"
				] === version;
			return {
				result: {
					tools: unchanged
						? []
						: [
								{
									name: "globex__create_invoice",
									annotations: { readOnlyHint: version === "v2" },
								},
							],
					_meta: {
						"com.tedix/catalogVersion": version,
						...(unchanged ? { "com.tedix/catalogUnchanged": true } : {}),
					},
				},
			};
		});
		const run = () =>
			executeApprovedKernelWrite({ env: env(service), payload: payload() });
		expect((await run()).ok).toBe(true);
		expect((await run()).ok).toBe(true);
		expect(
			service.calls.filter((c) => c.method === "tools/list")[1]?.params._meta,
		).toMatchObject({ "com.tedix/catalogVersion": "v1" });
		version = "v2";
		expect(await run()).toMatchObject({
			ok: false,
			error: expect.stringContaining("read-only"),
		});
		expect(service.calls.filter((c) => c.method === "tools/call")).toHaveLength(
			2,
		);
	});

	it("does not reuse catalogs across organizations or acting users", async () => {
		const service = mcpService((body) =>
			body.method === "tools/list"
				? {
						result: {
							...LISTED.result,
							_meta: { "com.tedix/catalogVersion": "v1" },
						},
					}
				: {
						result: { structuredContent: { id: "invoice-1" } },
					},
		);
		for (const overrides of [
			{},
			{ organizationId: "org-2" },
			{ initiatedByUserId: "user-2" },
		]) {
			expect(
				(
					await executeApprovedKernelWrite({
						env: env(service),
						payload: payload(overrides),
					})
				).ok,
			).toBe(true);
		}
		for (const call of service.calls.filter((c) => c.method === "tools/list"))
			expect(call.params._meta).not.toHaveProperty("com.tedix/catalogVersion");
	});

	it("refuses a catalog that changes between pages", async () => {
		const service = mcpService((body) => ({
			result: {
				tools: [{ name: "globex__create_invoice" }],
				...(body.params.cursor ? {} : { nextCursor: "page2" }),
				_meta: {
					"com.tedix/catalogVersion": body.params.cursor ? "v2" : "v1",
				},
			},
		}));
		expect(
			await executeApprovedKernelWrite({
				env: env(service),
				payload: payload(),
			}),
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("changed during pagination"),
		});
		expect(service.calls.every((c) => c.method === "tools/list")).toBe(true);
	});
});
