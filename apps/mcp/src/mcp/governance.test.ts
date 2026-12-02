import { describe, expect, it, vi } from "vite-plus/test";
import * as analytics from "./utils/analytics";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	callToolResultText,
	isTedixOwnedChannelPublishBoundary,
	requireDestructiveToolApproval,
	stripDestructiveApprovalArgs,
	textToolRequestBinding,
	withDestructiveApprovalSchema,
} from "./governance";
import { hashArguments, hashValue } from "@tedix/agent-governance/hash";
import { buildApprovalInputRequest } from "./mrtr";
import { resolveWireAnnotations } from "./tool-registration-policy";
import type { AppTool } from "./server-context";
import type { ServerContext } from "./server-context";
import { emptyApprovalPolicy } from "./organization-approval-policy.test-helper";

function approvalContext(
	elicitInput: (params: unknown) => Promise<unknown>,
): Pick<ServerContext, "server"> {
	return {
		server: {
			server: { elicitInput },
		},
	} as unknown as Pick<ServerContext, "server">;
}

const tool = { toolId: "delete_app", title: "Delete app" };

function approvalArgumentTool(
	properties: Record<string, JsonValue>,
): Pick<AppTool, "inputSchema"> {
	return {
		inputSchema: { type: "object", properties },
	};
}

describe("destructive approval schema presentation", () => {
	it("adds optional fields without changing the original upstream contract", () => {
		const tool = approvalArgumentTool({ id: { type: "string" } });
		tool.inputSchema.required = ["id"];
		const original = structuredClone(tool.inputSchema);
		const schema = withDestructiveApprovalSchema(tool, {
			destructiveHint: true,
		});
		expect(schema.properties).toMatchObject({
			confirmDestructive: { type: "boolean" },
			reason: { type: "string" },
		});
		expect(schema.required).toEqual(["id"]);
		expect(tool.inputSchema).toEqual(original);
		expect(
			stripDestructiveApprovalArgs(tool, {
				id: "one",
				confirmDestructive: true,
				reason: "Authorized",
			}),
		).toEqual({ id: "one" });
	});
	it("preserves declared fields and leaves read-only schemas unchanged", () => {
		const tool = approvalArgumentTool({
			reason: { type: "string", enum: ["business"] },
		});
		expect(
			withDestructiveApprovalSchema(tool, { destructiveHint: true }).properties
				?.reason,
		).toEqual(tool.inputSchema.properties?.reason);
		expect(withDestructiveApprovalSchema(tool, { readOnlyHint: true })).toBe(
			tool.inputSchema,
		);
		expect(withDestructiveApprovalSchema(tool, undefined)).toBe(
			tool.inputSchema,
		);
	});
});

describe("destructive approval argument stripping", () => {
	it.each([
		{ confirmDestructive: false, reason: "Approved through elicitation" },
		{ reason: "Approved through grant" },
	])("strips undeclared fields after other approval paths: %j", (approval) => {
		expect(
			stripDestructiveApprovalArgs(
				approvalArgumentTool({ id: { type: "string" } }),
				{ id: "one", ...approval },
			),
		).toEqual({ id: "one" });
	});
	it("removes undeclared Tedix approval fields without mutating caller input", () => {
		const args = {
			presentationId: "deck-1",
			requests: [],
			confirmDestructive: true,
			reason: "Operator authorized the validation probe",
		};

		expect(
			stripDestructiveApprovalArgs(approvalArgumentTool({}), args),
		).toEqual({
			presentationId: "deck-1",
			requests: [],
		});
		expect(args).toHaveProperty("confirmDestructive", true);
		expect(args).toHaveProperty(
			"reason",
			"Operator authorized the validation probe",
		);
	});

	it("preserves approval fields that belong to the declared tool contract", () => {
		const args = {
			confirmDestructive: true,
			reason: "Operator authorized the workflow",
		};
		const declaredTool = approvalArgumentTool({
			confirmDestructive: { type: "boolean" },
			reason: { type: "string" },
		});

		expect(stripDestructiveApprovalArgs(declaredTool, args)).toBe(args);
	});

	it("preserves a declared business reason while removing only confirmation", () => {
		const args = {
			confirmDestructive: true,
			reason: "Required by the provider",
		};

		expect(
			stripDestructiveApprovalArgs(
				approvalArgumentTool({ reason: { type: "string" } }),
				args,
			),
		).toEqual({ reason: "Required by the provider" });
	});
});

describe("destructive tool approval", () => {
	it("skips elicitation for non-destructive tools", async () => {
		const elicitInput = vi.fn();

		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			{ ...tool, toolId: "get_app" },
			{
				destructiveHint: false,
				readOnlyHint: true,
			},
		);

		expect(result).toBeNull();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it.each([
		{ action: "accept", content: { reason: "requested by owner" } },
		{ action: "accept", content: { reason: " " } },
		{ action: "decline" },
		{ action: "cancel" },
	])("denies without sending an in-band prompt (%j)", async (response) => {
		const elicitInput = vi.fn(async () => response);
		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			tool,
			{ destructiveHint: true },
		);
		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain("confirmDestructive:true");
		expect(callToolResultText(result!)).toContain("non-empty reason");
		expect(callToolResultText(result!)).toContain("No side effect");
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("fails closed when elicitation is unavailable", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const elicitInput = vi.fn(async () => {
			throw new Error("Client does not support elicitation");
		});

		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			tool,
			{
				destructiveHint: true,
			},
		);

		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"destructive approval is unavailable",
		);
		expect(callToolResultText(result!)).toContain("No side effect");
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining("denied before side effect"),
		);
		warn.mockRestore();
	});

	it("points a non-elicitation client at confirmDestructive instead of a dead end", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		// The agent-native/claude.ai shape: the host refuses the prompt and the
		// serving connection carries no modern protocol marker, so neither the
		// modern-restriction regex nor servingConnectionIsModern() matches. The
		// recovery instruction must still be emitted — confirmDestructive is
		// evaluated earlier and unconditionally, so it is a legal recovery here.
		const elicitInput = vi.fn(async () => {
			throw new Error("Client does not support form elicitation.");
		});

		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			tool,
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		const text = callToolResultText(result!);
		expect(text).toContain("destructive approval is unavailable");
		expect(text).toContain("confirmDestructive:true");
		expect(text).toContain("non-empty reason");
		expect(text).toContain("No side effect");
		warn.mockRestore();
	});

	it("does not accept a caller-supplied dryRun as proof that a destructive tool is a preview", async () => {
		const elicitInput = vi.fn(async () => {
			throw new Error("interactive approval is unavailable");
		});

		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			tool,
			{ destructiveHint: true },
			{ args: { dryRun: true } },
		);

		expect(result?.isError).toBe(true);
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("allows an explicit stateless confirmation only with a reason", async () => {
		const elicitInput = vi.fn(async () => {
			throw new Error("should not prompt after explicit confirmation");
		});

		const onApprovalEvidence = vi.fn();
		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			tool,
			{ destructiveHint: true },
			{
				args: {
					confirmDestructive: true,
					reason: "operator requested cleanup",
				},
				onApprovalEvidence,
			},
		);

		expect(result).toBeNull();
		expect(elicitInput).not.toHaveBeenCalled();
		// The caller is its own approver; nothing was shown and nothing bound.
		expect(onApprovalEvidence).toHaveBeenCalledWith({
			kind: "self_confirmation",
			approverId: "anonymous",
			approvedAt: expect.any(String),
			singleUse: false,
			reason: "operator requested cleanup",
		});
	});

	it("rejects explicit stateless confirmation without a reason", async () => {
		const result = await requireDestructiveToolApproval(
			approvalContext(vi.fn()),
			tool,
			{ destructiveHint: true },
			{ args: { confirmDestructive: true, reason: " " } },
		);
		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain("reason is required");
	});

	it("does not treat omitted or false dryRun as a preview", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const elicitInput = vi.fn(async () => {
			throw new Error("Client does not support elicitation");
		});

		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			tool,
			{ destructiveHint: true },
			{ args: { dryRun: false } },
		);

		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"destructive approval is unavailable",
		);
		warn.mockRestore();
	});
});

// Agent caller (tedi/service identity) → synchronous MRTR, never elicitInput.
function agentApprovalContext(
	elicitInput: (params: unknown) => Promise<unknown>,
	authType: "tedi" | "service" = "tedi",
	requireExplicitApprovalPolicy = false,
): Pick<ServerContext, "server"> {
	return {
		server: { server: { elicitInput } },
		callerIdentity: { authType, tediId: "tedi-1" },
		app: { organizationId: "org-1" },
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: vi.fn(async () => ({
					requireExplicitApprovalPolicy,
					approvalPolicy: emptyApprovalPolicy("org-1"),
				})),
			},
		},
	} as unknown as Pick<ServerContext, "server">;
}

function requiredRequestState(result: unknown): string {
	if (!result || typeof result !== "object") {
		throw new Error("missing input-required result");
	}
	const meta = (result as { _meta?: unknown })._meta;
	if (!meta || typeof meta !== "object")
		throw new Error("missing result metadata");
	const marker = (meta as Record<string, unknown>)["tedix/inputRequired"];
	if (!marker || typeof marker !== "object") {
		throw new Error("missing input-required marker");
	}
	const requestState = (marker as Record<string, unknown>).requestState;
	if (typeof requestState !== "string") {
		throw new Error("missing request state");
	}
	return requestState;
}

describe("destructive tool approval — synchronous MRTR (agent)", () => {
	it("answers an unreadable autonomy policy with a typed error a client may resend", async () => {
		const ctx = agentApprovalContext(vi.fn()) as unknown as {
			apiClient: { mcpGovernance: { resolveAgentTransportPolicy: unknown } };
		};
		ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy = vi.fn(
			async () => {
				throw new Error("policy backend unavailable");
			},
		);
		const result = await requireDestructiveToolApproval(
			ctx as unknown as Pick<ServerContext, "server">,
			tool,
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"no side effect was executed",
		);
		expect(result?._meta).toEqual({
			code: "autonomous_policy_unavailable",
			details: { executed: false, retryAfterSeconds: 5 },
		});
	});

	it("returns input_required (not elicitInput) on first touch for an agent", async () => {
		const elicitInput = vi.fn();

		const result = await requireDestructiveToolApproval(
			agentApprovalContext(elicitInput),
			tool,
			{
				destructiveHint: true,
			},
		);

		expect(elicitInput).not.toHaveBeenCalled();
		const marker = result?._meta?.["tedix/inputRequired"] as
			| { requestState?: string; inputRequests?: Record<string, unknown> }
			| undefined;
		expect(typeof marker?.requestState).toBe("string");
		expect(marker?.inputRequests).toHaveProperty("approval");
	});

	it.each([
		{ name: "form-only", elicitation: { form: {} }, sendsForm: true },
		{ name: "empty", elicitation: {}, sendsForm: true },
		{ name: "URL-only", elicitation: { url: {} }, sendsForm: false },
	])(
		"negotiates approval with a modern $name client",
		async ({ elicitation, sendsForm }) => {
			const elicitInput = vi.fn();
			const result = await requireDestructiveToolApproval(
				approvalContext(elicitInput),
				tool,
				{ destructiveHint: true },
				{
					extra: {
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": { elicitation },
						},
					},
				},
			);
			expect(elicitInput).not.toHaveBeenCalled();
			const marker = result?._meta?.["tedix/inputRequired"] as
				| { requestState?: string; inputRequests?: Record<string, unknown> }
				| undefined;
			if (sendsForm) {
				expect(typeof marker?.requestState).toBe("string");
				expect(marker?.inputRequests).toMatchObject({
					approval: { method: "elicitation/create", params: { mode: "form" } },
				});
			} else {
				expect(marker).toBeUndefined();
				expect(result?.isError).toBe(true);
				expect(callToolResultText(result!)).toContain(
					"No side effect was executed",
				);
			}
		},
	);

	it("denies a non-agent caller on a legacy connection without sending a prompt", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "ok" },
		}));
		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			tool,
			{
				destructiveHint: true,
			},
		);
		expect(elicitInput).not.toHaveBeenCalled();
		expect(result?.isError).toBe(true);
	});

	it("proceeds on retry with a valid requestState + reason", async () => {
		const elicitInput = vi.fn();
		const ctx = agentApprovalContext(elicitInput);

		const first = await requireDestructiveToolApproval(ctx, tool, {
			destructiveHint: true,
		});
		const requestState = requiredRequestState(first);

		const onApprovalEvidence = vi.fn();
		const retry = await requireDestructiveToolApproval(
			ctx,
			tool,
			{ destructiveHint: true },
			{
				extra: {
					_meta: {
						"tedix/inputResponses": {
							requestState,
							content: { reason: "approved by kernel" },
						},
					},
				},
				onApprovalEvidence,
			},
		);

		expect(retry).toBeNull();
		expect(elicitInput).not.toHaveBeenCalled();
		// The answerer saw the input request built for the tool's display name.
		// This unbound state carries no binding, so no arguments are claimed.
		expect(onApprovalEvidence).toHaveBeenCalledWith({
			kind: "elicitation",
			approverId: "tedi-1",
			approvedAt: expect.any(String),
			presentedHash: await hashValue(buildApprovalInputRequest("Delete app")),
			singleUse: false,
			reason: "approved by kernel",
		});
	});

	describe("binding a direct tool call's answer to its arguments", () => {
		const boundTool = {
			...tool,
			inputSchema: {
				type: "object" as const,
				properties: { id: { type: "string" } },
			},
		};
		const retryWith = (
			requestState: string,
			binding: Awaited<ReturnType<typeof textToolRequestBinding>>,
			onApprovalEvidence = vi.fn(),
		) =>
			requireDestructiveToolApproval(
				agentApprovalContext(vi.fn()),
				boundTool,
				{ destructiveHint: true },
				{
					...binding,
					onApprovalEvidence,
					extra: {
						_meta: {
							"tedix/inputResponses": {
								requestState,
								content: { reason: "approved for app-1" },
							},
						},
					},
				},
			);
		async function answeredState(args: Record<string, unknown>) {
			const first = await requireDestructiveToolApproval(
				agentApprovalContext(vi.fn()),
				boundTool,
				{ destructiveHint: true },
				await textToolRequestBinding(boundTool, args),
			);
			return requiredRequestState(first);
		}

		it("accepts the same call, ignoring the approval-only fields a retry adds", async () => {
			const requestState = await answeredState({ id: "app-1" });
			const onApprovalEvidence = vi.fn();
			const retryArgs = {
				id: "app-1",
				confirmDestructive: true,
				reason: "approved for app-1",
			};
			const binding = await textToolRequestBinding(boundTool, retryArgs);
			expect(
				await retryWith(requestState, binding, onApprovalEvidence),
			).toBeNull();
			// Same function as the record's argsHash, over the call's own arguments.
			expect(binding.requestBindingArgsHash).toBe(
				await hashArguments({ id: "app-1" }),
			);
			expect(onApprovalEvidence).toHaveBeenCalledWith(
				expect.objectContaining({
					kind: "elicitation",
					boundArgsHash: binding.requestBindingArgsHash,
				}),
			);
		});

		it("refuses the same answer for different arguments", async () => {
			const requestState = await answeredState({ id: "app-1" });
			const onApprovalEvidence = vi.fn();
			const retry = await retryWith(
				requestState,
				await textToolRequestBinding(boundTool, { id: "app-2" }),
				onApprovalEvidence,
			);
			expect(retry?.isError).toBe(true);
			expect(callToolResultText(retry!)).toContain(
				"requestState is invalid (request_mismatch)",
			);
			expect(onApprovalEvidence).not.toHaveBeenCalled();
		});

		it("refuses an unbound state issued before calls were bound", async () => {
			// States live 300 seconds, so refusing an unbound one costs at most one
			// fresh approval round during a deploy.
			const first = await requireDestructiveToolApproval(
				agentApprovalContext(vi.fn()),
				boundTool,
				{ destructiveHint: true },
			);
			const retry = await retryWith(
				requiredRequestState(first),
				await textToolRequestBinding(boundTool, { id: "app-1" }),
			);
			expect(retry?.isError).toBe(true);
			expect(callToolResultText(retry!)).toContain("request_mismatch");
		});

		it("keeps a declared reason argument inside the binding", async () => {
			const declared = {
				...boundTool,
				inputSchema: {
					type: "object" as const,
					properties: { id: { type: "string" }, reason: { type: "string" } },
				},
			};
			expect(
				(await textToolRequestBinding(declared, { id: "a", reason: "x" }))
					.requestBinding,
			).not.toBe(
				(await textToolRequestBinding(declared, { id: "a", reason: "y" }))
					.requestBinding,
			);
		});
	});

	it("proceeds on canonical retry params adapted through metadata", async () => {
		const elicitInput = vi.fn();
		const ctx = agentApprovalContext(elicitInput);

		const first = await requireDestructiveToolApproval(ctx, tool, {
			destructiveHint: true,
		});
		const requestState = requiredRequestState(first);

		const retry = await requireDestructiveToolApproval(
			ctx,
			tool,
			{ destructiveHint: true },
			{
				extra: {
					_meta: {
						"tedix/inputResponses": {
							requestState,
							inputResponses: {
								approval: { content: { reason: "canonical approval" } },
							},
						},
					},
				},
			},
		);

		expect(retry).toBeNull();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("fails closed on a forged/invalid requestState", async () => {
		const result = await requireDestructiveToolApproval(
			agentApprovalContext(vi.fn()),
			tool,
			{ destructiveHint: true },
			{
				extra: {
					_meta: {
						"tedix/inputResponses": {
							requestState: "not.valid",
							content: { reason: "sneaky" },
						},
					},
				},
			},
		);

		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain("requestState is invalid");
		expect(callToolResultText(result!)).toContain("No side effect");
	});

	it("fails closed on retry without a reason", async () => {
		const ctx = agentApprovalContext(vi.fn());
		const first = await requireDestructiveToolApproval(ctx, tool, {
			destructiveHint: true,
		});
		const requestState = requiredRequestState(first);

		const retry = await requireDestructiveToolApproval(
			ctx,
			tool,
			{ destructiveHint: true },
			{
				extra: {
					_meta: {
						"tedix/inputResponses": { requestState, content: { reason: "  " } },
					},
				},
			},
		);

		expect(retry?.isError).toBe(true);
		expect(callToolResultText(retry!)).toContain("reason is required");
	});

	it("rejects a requestState minted for a different tool", async () => {
		const ctx = agentApprovalContext(vi.fn());
		const first = await requireDestructiveToolApproval(ctx, tool, {
			destructiveHint: true,
		});
		const requestState = requiredRequestState(first);

		// Same state, different tool → must not open the gate.
		const retry = await requireDestructiveToolApproval(
			ctx,
			{ toolId: "drop_database", title: "Drop database" },
			{ destructiveHint: true },
			{
				extra: {
					_meta: {
						"tedix/inputResponses": {
							requestState,
							content: { reason: "wrong tool" },
						},
					},
				},
			},
		);

		expect(retry?.isError).toBe(true);
		expect(callToolResultText(retry!)).toContain("requestState is invalid");
	});

	// MRTR spec: servers MUST NOT send an inputRequests entry the client has not
	// declared support for — no declared `elicitation` capability means no
	// `elicitation/create`-typed approval inputRequest.
	const CLIENT_CAPABILITIES_META_KEY =
		"io.modelcontextprotocol/clientCapabilities";
	const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

	it("returns input_required for a tasks-capable caller that declared elicitation", async () => {
		const elicitInput = vi.fn();

		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			tool,
			{ destructiveHint: true },
			{
				extra: {
					_meta: {
						[CLIENT_CAPABILITIES_META_KEY]: {
							elicitation: { form: {} },
							extensions: { [TASKS_EXTENSION]: {} },
						},
					},
				},
			},
		);

		expect(elicitInput).not.toHaveBeenCalled();
		const marker = result?._meta?.["tedix/inputRequired"] as
			| { requestState?: string; inputRequests?: Record<string, unknown> }
			| undefined;
		expect(typeof marker?.requestState).toBe("string");
		expect(marker?.inputRequests).toHaveProperty("approval");
	});

	it("never sends the elicitation inputRequest to a tasks-capable caller without declared elicitation", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const elicitInput = vi.fn(async () => {
			throw new Error("Client does not support elicitation");
		});

		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			tool,
			{ destructiveHint: true },
			{
				extra: {
					_meta: {
						[CLIENT_CAPABILITIES_META_KEY]: {
							extensions: { [TASKS_EXTENSION]: {} },
						},
					},
				},
			},
		);

		expect(result?._meta?.["tedix/inputRequired"]).toBeUndefined();
		expect(elicitInput).not.toHaveBeenCalled();
		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"destructive approval is unavailable",
		);
		expect(callToolResultText(result!)).toContain("No side effect");
		warn.mockRestore();
	});

	it("blocks the elicitation inputRequest for a tedi caller that declared capabilities without elicitation", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const elicitInput = vi.fn(async () => {
			throw new Error("Client does not support elicitation");
		});

		const result = await requireDestructiveToolApproval(
			agentApprovalContext(elicitInput),
			tool,
			{ destructiveHint: true },
			{
				extra: {
					_meta: {
						[CLIENT_CAPABILITIES_META_KEY]: {
							extensions: { [TASKS_EXTENSION]: {} },
						},
					},
				},
			},
		);

		expect(result?._meta?.["tedix/inputRequired"]).toBeUndefined();
		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"destructive approval is unavailable",
		);
		warn.mockRestore();
	});

	it("keeps sync-MRTR for a tedi caller that declared elicitation", async () => {
		const elicitInput = vi.fn();

		const result = await requireDestructiveToolApproval(
			agentApprovalContext(elicitInput),
			tool,
			{ destructiveHint: true },
			{
				extra: {
					_meta: {
						[CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } },
					},
				},
			},
		);

		expect(elicitInput).not.toHaveBeenCalled();
		const marker = result?._meta?.["tedix/inputRequired"] as
			| { requestState?: string }
			| undefined;
		expect(typeof marker?.requestState).toBe("string");
	});

	it("denies without an in-band prompt when sync-MRTR is disabled (Code Mode)", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "code mode" },
		}));

		const result = await requireDestructiveToolApproval(
			agentApprovalContext(elicitInput),
			tool,
			{ destructiveHint: true },
			{ allowSyncMrtr: false },
		);

		expect(result?.isError).toBe(true);
		expect(elicitInput).not.toHaveBeenCalled();
	});
});

// =============================================================================
// Grant fast path (Batch 4 — isolated MCP-gateway grant layer)
// =============================================================================

function grantApprovalContext(input: {
	elicitInput: (params: unknown) => Promise<unknown>;
	resolveToolApprovalGrant?: (args: unknown) => Promise<unknown>;
	resolveWorkItemAuthorization?: (args: unknown) => Promise<unknown>;
	// Defaults to "user" (non-agent) so a fall-through in these tests exercises
	// the legacy elicitInput() path directly rather than the agent sync-MRTR
	// input_required round-trip — the grant check itself runs identically
	// before either branch, so this only affects what "fell through" looks
	// like in assertions.
	authType?: "tedi" | "service" | "user" | "external_agent" | "oauth";
	organizationId?: string | null;
	appSlug?: string | null;
	connectionLabel?: string;
}): Pick<ServerContext, "server"> {
	return {
		server: { server: { elicitInput: input.elicitInput } },
		callerIdentity: {
			authType: input.authType ?? "user",
			userId: "user-1",
			tediId: "tedi-1",
		},
		app:
			input.organizationId === null
				? {}
				: { organizationId: input.organizationId ?? "org-1" },
		appSlug: input.appSlug === null ? undefined : (input.appSlug ?? "shop"),
		connectionLabel: input.connectionLabel,
		apiClient:
			input.resolveToolApprovalGrant || input.resolveWorkItemAuthorization
				? {
						mcpGovernance: {
							resolveAgentTransportPolicy: vi.fn(async () => ({
								approvalPolicy: emptyApprovalPolicy(
									input.organizationId ?? "org-1",
								),
							})),
							resolveToolApprovalGrant:
								input.resolveToolApprovalGrant ?? vi.fn(),
							resolveWorkItemAuthorization:
								input.resolveWorkItemAuthorization ?? vi.fn(),
						},
					}
				: undefined,
	} as unknown as Pick<ServerContext, "server">;
}

describe("destructive tool approval — grant fast path", () => {
	it("skips the grant lookup entirely when approvalPolicy is absent (today's behavior)", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "no grant policy configured" },
		}));
		const resolveToolApprovalGrant = vi.fn();

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput, resolveToolApprovalGrant }),
			{ ...tool, config: {} },
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(resolveToolApprovalGrant).not.toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("skips the grant lookup entirely when config is null — the actual D1 shape for the overwhelming majority of tools (`AppTool.config: Record<string, JsonValue> | null`), as opposed to an empty object", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "null config, fully wired agent context" },
		}));
		const resolveToolApprovalGrant = vi.fn();

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput, resolveToolApprovalGrant }),
			{ ...tool, config: null },
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(resolveToolApprovalGrant).not.toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("skips the grant lookup entirely when approvalPolicy is 'never'", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "explicit never" },
		}));
		const resolveToolApprovalGrant = vi.fn();

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput, resolveToolApprovalGrant }),
			{ ...tool, config: { approvalPolicy: "never" } },
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(resolveToolApprovalGrant).not.toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("treats a malformed approvalPolicy value as 'never' — never calls the grant lookup", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "malformed policy" },
		}));
		const resolveToolApprovalGrant = vi.fn();

		const malformedTool = {
			...tool,
			config: { approvalPolicy: "sometimes" },
		} as unknown as typeof tool & { config: Record<string, JsonValue> };
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput, resolveToolApprovalGrant }),
			malformedTool,
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(resolveToolApprovalGrant).not.toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("'once' policy: an approved grant skips elicitation entirely", async () => {
		const elicitInput = vi.fn();
		const resolveToolApprovalGrant = vi.fn(async () => ({
			approved: true,
			grantId: "grant-1",
		}));
		const onApprovalEvidence = vi.fn();

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput, resolveToolApprovalGrant }),
			{ ...tool, config: { approvalPolicy: "once" } },
			{ destructiveHint: true },
			{ onApprovalEvidence },
		);

		expect(result).toBeNull();
		// A grant binds caller, app and tool, never arguments.
		expect(onApprovalEvidence).toHaveBeenCalledWith({
			kind: "durable_grant",
			approverId: "grant:grant-1",
			approvedAt: expect.any(String),
			singleUse: true,
			policy: { ruleId: "grant-1" },
		});
		expect(elicitInput).not.toHaveBeenCalled();
		expect(resolveToolApprovalGrant).toHaveBeenCalledWith({
			organizationId: "org-1",
			subjectId: "user-1",
			appSlug: "shop",
			toolId: "delete_app",
			grantKind: "once",
		});
	});

	it("'always' policy: an approved grant skips elicitation entirely", async () => {
		const elicitInput = vi.fn();
		const resolveToolApprovalGrant = vi.fn(async () => ({
			approved: true,
			grantId: "grant-2",
		}));
		const onApprovalEvidence = vi.fn();

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput, resolveToolApprovalGrant }),
			{ ...tool, config: { approvalPolicy: "always" } },
			{ destructiveHint: true },
			{ onApprovalEvidence },
		);

		expect(result).toBeNull();
		expect(onApprovalEvidence).toHaveBeenCalledWith(
			expect.objectContaining({ kind: "durable_grant", singleUse: false }),
		);
		expect(elicitInput).not.toHaveBeenCalled();
		expect(resolveToolApprovalGrant).toHaveBeenCalledWith(
			expect.objectContaining({ grantKind: "always" }),
		);
	});

	it("denies when the resolve call returns approved:false (no matching grant)", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "fell through" },
		}));
		const resolveToolApprovalGrant = vi.fn(async () => ({
			approved: false,
			grantId: null,
		}));

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput, resolveToolApprovalGrant }),
			{ ...tool, config: { approvalPolicy: "once" } },
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(resolveToolApprovalGrant).toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("denies a lost consume CAS without another approval path", async () => {
		const elicitInput = vi.fn(async () => ({ action: "decline" }));
		const resolveToolApprovalGrant = vi.fn(async () => ({
			approved: false,
			grantId: null,
		}));

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput, resolveToolApprovalGrant }),
			{ ...tool, config: { approvalPolicy: "once" } },
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"requires a current durable grant",
		);
	});

	it("denies a resolve-call network error without another approval path", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "fell through after error" },
		}));
		const resolveToolApprovalGrant = vi.fn(async () => {
			throw new Error("network down");
		});

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput, resolveToolApprovalGrant }),
			{ ...tool, config: { approvalPolicy: "always" } },
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(elicitInput).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it("denies when apiClient is unavailable", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "no apiClient" },
		}));

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput }), // no resolveToolApprovalGrant → no apiClient
			{ ...tool, config: { approvalPolicy: "once" } },
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("denies when organizationId is unavailable", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "no org" },
		}));
		const resolveToolApprovalGrant = vi.fn(async () => ({
			approved: true,
			grantId: "should-not-be-used",
		}));

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveToolApprovalGrant,
				organizationId: null,
			}),
			{ ...tool, config: { approvalPolicy: "once" } },
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(resolveToolApprovalGrant).not.toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("denies when appSlug is unavailable", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "no appSlug" },
		}));
		const resolveToolApprovalGrant = vi.fn(async () => ({
			approved: true,
			grantId: "should-not-be-used",
		}));

		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveToolApprovalGrant,
				appSlug: null,
			}),
			{ ...tool, config: { approvalPolicy: "once" } },
			{ destructiveHint: true },
		);

		expect(result?.isError).toBe(true);
		expect(resolveToolApprovalGrant).not.toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("a grant approval for one tool is scoped by toolId in the resolve call — never silently reused for another tool", async () => {
		const elicitInput = vi.fn();
		const resolveToolApprovalGrant = vi.fn(async (args: unknown) => {
			const { toolId } = args as { toolId: string };
			// Simulate the server-side exact-scope enforcement: only this exact
			// tool id is approved.
			return toolId === "delete_app"
				? { approved: true, grantId: "grant-3" }
				: { approved: false, grantId: null };
		});

		const approvedResult = await requireDestructiveToolApproval(
			grantApprovalContext({ elicitInput, resolveToolApprovalGrant }),
			{ ...tool, config: { approvalPolicy: "once" } },
			{ destructiveHint: true },
		);
		expect(approvedResult).toBeNull();
		expect(elicitInput).not.toHaveBeenCalled();

		const declineOnFallthrough = vi.fn(async () => ({ action: "decline" }));
		const deniedResult = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput: declineOnFallthrough,
				resolveToolApprovalGrant,
			}),
			{
				toolId: "drop_database",
				title: "Drop database",
				config: { approvalPolicy: "once" },
			},
			{ destructiveHint: true },
		);
		expect(deniedResult?.isError).toBe(true);
		expect(declineOnFallthrough).not.toHaveBeenCalled();
	});
});

describe("destructive tool approval — Work Item authorization", () => {
	const authorized = {
		approved: true,
		reason: "active_user_receipt",
		workItemId: "leaf-1",
		authorizationScopeWorkItemId: "campaign-1",
		authorizationCommentId: "comment-1",
		attemptId: "attempt-1",
		campaignKey: "promptwatch-repositioning",
		validUntil: "2026-08-01T12:00:00.000Z",
	};
	const ownedChannelPublish = {
		routes: [
			"tedix-unified:cms_landing__content_publish",
			"tedix-unified:cms_tedix__content_publish",
			"tedix-unified:cms-tedix__content_publish",
			"cms-tedix-landing:cms__content_publish",
			"cms-tedix-landing:content_publish",
			"cms-tedix:cms__content_publish",
			"cms-tedix:content_publish",
		],
		connectionLabels: ["tedix"],
	};
	const publishTool = {
		toolId: "cms_landing__content_publish",
		title: "Publish content",
		config: { approvalPolicy: "work_item" as const, ownedChannelPublish },
	};
	const publishArgs = { collection: "posts", id: "post-1" };

	it("matches configured publish routes and prefers the aggregate credential label", () => {
		const cases = [
			[
				"tedix-unified",
				"cms_landing__content_publish",
				undefined,
				undefined,
				true,
			],
			["cms-tedix-landing", "content_publish", undefined, undefined, true],
			["acme-unified", "content_publish", " Tedix ", undefined, true],
			["acme-unified", "content_publish", "acme", " Tedix ", true],
			["acme-unified", "content_publish", "tedix", "acme", false],
			[
				"acme-unified",
				"cms_landing__content_publish",
				undefined,
				undefined,
				false,
			],
		] as const;
		for (const [
			appSlug,
			toolId,
			connectionLabel,
			aggregateLabel,
			expected,
		] of cases) {
			const context = grantApprovalContext({ appSlug, elicitInput: vi.fn() });
			expect(
				isTedixOwnedChannelPublishBoundary(
					{ ...context, connectionLabel },
					{
						toolId,
						title: toolId,
						config: {
							ownedChannelPublish,
							...(aggregateLabel === undefined
								? {}
								: { _aggregateConnectionLabel: aggregateLabel }),
						},
					},
				),
				JSON.stringify({ appSlug, toolId, connectionLabel, aggregateLabel }),
			).toBe(expected);
		}
	});

	it("keeps an undeclared tool off the owned-channel boundary", () => {
		const undeclared: Array<Record<string, JsonValue> | null> = [
			null,
			{},
			{ ownedChannelPublish: ["tedix"] },
		];
		for (const config of undeclared) {
			expect(
				isTedixOwnedChannelPublishBoundary(
					{
						appSlug: "tedix-unified",
						connectionLabel: "tedix",
					} as Parameters<typeof isTedixOwnedChannelPublishBoundary>[0],
					{ toolId: "notes__content_publish", title: "Publish", config },
				),
			).toBe(false);
		}
	});

	it("allows an agent only when the API resolves an active owner/admin receipt", async () => {
		const elicitInput = vi.fn();
		const onApprovalEvidence = vi.fn();
		const resolveWorkItemAuthorization = vi.fn(async () => authorized);
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveWorkItemAuthorization,
				authType: "tedi",
				appSlug: "tedix-unified",
			}),
			publishTool,
			{ destructiveHint: true },
			{
				allowSyncMrtr: false,
				autoConfirmAgent: true,
				args: publishArgs,
				onApprovalEvidence,
			},
		);

		expect(result).toBeNull();
		expect(onApprovalEvidence).toHaveBeenCalledWith({
			kind: "work_item_authorization",
			approverId: "work_item_comment:comment-1",
			approvedAt: expect.any(String),
			singleUse: false,
			policy: { ruleId: "comment-1" },
		});
		expect(elicitInput).not.toHaveBeenCalled();
		expect(resolveWorkItemAuthorization).toHaveBeenCalledWith({
			organizationId: "org-1",
			subjectId: "tedi-1",
			appSlug: "tedix-unified",
			toolId: "cms_landing__content_publish",
			args: publishArgs,
		});
	});

	it("enforces the exact Tedix publish boundary even if annotations/config are stale", async () => {
		const elicitInput = vi.fn();
		const resolveWorkItemAuthorization = vi.fn(async () => ({
			...authorized,
			approved: false,
			reason: "no_current_user_authorization",
		}));
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveWorkItemAuthorization,
				authType: "tedi",
				appSlug: "tedix-unified",
			}),
			{ ...publishTool, config: { ownedChannelPublish } },
			{ destructiveHint: false },
			{
				allowSyncMrtr: false,
				autoConfirmAgent: true,
				args: publishArgs,
			},
		);
		expect(result?.isError).toBe(true);
		expect(resolveWorkItemAuthorization).toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("keeps the retired blog publisher behind the gate", async () => {
		const resolveWorkItemAuthorization = vi.fn(async () => ({
			...authorized,
			approved: false,
			reason: "tool_scope_mismatch",
		}));
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput: vi.fn(),
				resolveWorkItemAuthorization,
				authType: "tedi",
				appSlug: "tedix-unified",
			}),
			{
				toolId: "cms_tedix__content_publish",
				title: "Retired blog",
				config: { ownedChannelPublish },
			},
			{ destructiveHint: false },
			{ autoConfirmAgent: true, args: publishArgs },
		);
		expect(result?.isError).toBe(true);
		expect(resolveWorkItemAuthorization).toHaveBeenCalled();
	});

	it("does not let an invented dryRun argument bypass the real publish gate", async () => {
		const elicitInput = vi.fn();
		const resolveWorkItemAuthorization = vi.fn(async () => ({
			...authorized,
			approved: false,
			reason: "no_current_user_authorization",
		}));
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveWorkItemAuthorization,
				authType: "tedi",
				appSlug: "tedix-unified",
			}),
			publishTool,
			{ destructiveHint: true },
			{
				allowSyncMrtr: false,
				autoConfirmAgent: true,
				args: { ...publishArgs, dryRun: true },
			},
		);

		expect(result?.isError).toBe(true);
		expect(resolveWorkItemAuthorization).toHaveBeenCalledWith(
			expect.objectContaining({
				args: expect.objectContaining({ dryRun: true }),
			}),
		);
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("denies the directly addressable Tedix CMS host before agent auto-confirm", async () => {
		const elicitInput = vi.fn();
		const resolveWorkItemAuthorization = vi.fn(async () => ({
			...authorized,
			approved: false,
			reason: "tool_scope_mismatch",
		}));
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveWorkItemAuthorization,
				authType: "tedi",
				appSlug: "cms-tedix-landing",
			}),
			{
				toolId: "cms__content_publish",
				title: "Publish Content",
				config: { _aggregateConnectionLabel: "tedix", ownedChannelPublish },
			},
			{ destructiveHint: true },
			{
				allowSyncMrtr: false,
				autoConfirmAgent: true,
				args: publishArgs,
			},
		);

		expect(result?.isError).toBe(true);
		expect(resolveWorkItemAuthorization).toHaveBeenCalledWith(
			expect.objectContaining({
				appSlug: "cms-tedix-landing",
				toolId: "cms__content_publish",
			}),
		);
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("denies the base CMS host when its inbound connection targets Tedix", async () => {
		const elicitInput = vi.fn();
		const resolveWorkItemAuthorization = vi.fn(async () => ({
			...authorized,
			approved: false,
			reason: "tool_scope_mismatch",
		}));
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveWorkItemAuthorization,
				authType: "tedi",
				appSlug: "cms",
				connectionLabel: "tedix",
			}),
			{
				toolId: "content_publish",
				title: "Publish Content",
				config: { ownedChannelPublish },
			},
			{ destructiveHint: true },
			{
				allowSyncMrtr: false,
				autoConfirmAgent: true,
				args: publishArgs,
			},
		);

		expect(result?.isError).toBe(true);
		expect(resolveWorkItemAuthorization).toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("requires ordinary approval for sibling CMS publishing without imposing the Tedix Work Item policy", async () => {
		const elicitInput = vi.fn();
		const resolveWorkItemAuthorization = vi.fn();
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveWorkItemAuthorization,
				authType: "tedi",
				appSlug: "tedix-unified",
			}),
			{
				toolId: "cms-acme__content_publish",
				title: "Publish Acme content",
				config: {
					ownedChannelPublish,
					approvalPolicies: {
						"tedix-unified:cms_landing__content_publish": "work_item",
					},
				},
			},
			{ destructiveHint: true },
			{
				allowSyncMrtr: false,
				autoConfirmAgent: true,
				args: publishArgs,
			},
		);
		expect(result?.isError).toBe(true);
		expect(resolveWorkItemAuthorization).not.toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("denies before agent auto-confirm when the receipt is absent", async () => {
		const elicitInput = vi.fn();
		const resolveWorkItemAuthorization = vi.fn(async () => ({
			...authorized,
			approved: false,
			reason: "no_current_user_authorization",
			authorizationCommentId: null,
		}));
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveWorkItemAuthorization,
				authType: "tedi",
				appSlug: "tedix-unified",
			}),
			publishTool,
			{ destructiveHint: true },
			{
				allowSyncMrtr: false,
				autoConfirmAgent: true,
				args: publishArgs,
			},
		);

		expect(result?.isError).toBe(true);
		// "owner/admin" dropped deliberately: an accountable non-human principal
		// may hold this authority, so a denial that still says
		// "owner/admin" would send an agent hunting for a human who is not
		// required. The denial must stay specific about what is missing.
		expect(callToolResultText(result!)).toContain(
			"no current server-attributed authorization receipt from an accountable principal",
		);
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("denies before agent auto-confirm when authorization resolution errors", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const elicitInput = vi.fn();
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveWorkItemAuthorization: async () => {
					throw new Error("API unavailable");
				},
				authType: "tedi",
				appSlug: "tedix-unified",
			}),
			publishTool,
			{ destructiveHint: true },
			{
				allowSyncMrtr: false,
				autoConfirmAgent: true,
				args: publishArgs,
			},
		);

		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"authorization_lookup_failed",
		);
		expect(elicitInput).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it("gates a verified external agent even without declared Tasks capabilities", async () => {
		const elicitInput = vi.fn();
		const resolveWorkItemAuthorization = vi.fn(async () => ({
			...authorized,
			approved: false,
			reason: "no_active_tedi_leaf",
		}));
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveWorkItemAuthorization,
				authType: "external_agent",
				appSlug: "tedix-unified",
			}),
			publishTool,
			{ destructiveHint: true },
			{
				allowSyncMrtr: false,
				autoConfirmAgent: true,
				args: publishArgs,
			},
		);

		expect(result?.isError).toBe(true);
		expect(resolveWorkItemAuthorization).toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("requires stateless confirmation for a user principal", async () => {
		const elicitInput = vi.fn(async () => ({
			action: "accept",
			content: { reason: "owner publication" },
		}));
		const resolveWorkItemAuthorization = vi.fn();
		const result = await requireDestructiveToolApproval(
			grantApprovalContext({
				elicitInput,
				resolveWorkItemAuthorization,
				authType: "user",
				appSlug: "tedix-unified",
			}),
			publishTool,
			{ destructiveHint: true },
			{ args: publishArgs },
		);

		expect(result?.isError).toBe(true);
		expect(resolveWorkItemAuthorization).not.toHaveBeenCalled();
		expect(elicitInput).not.toHaveBeenCalled();
	});
});

describe("destructive tool approval — autonomous agent auto-confirm (Code Mode)", () => {
	for (const approvalPolicy of ["once", "always"] as const) {
		const failures =
			approvalPolicy === "once"
				? [
						"denied",
						"missing_grant_id",
						"error",
						"no_api",
						"no_org",
						"no_app",
						"no_identity",
						"no_subject",
					]
				: ["denied"];
		it.each(failures)(
			`${approvalPolicy} denies %s before agent auto-confirm or explicit confirmation`,
			async (failure) => {
				const elicitInput = vi.fn(async () => ({
					action: "accept",
					content: { reason: "must not bypass" },
				}));
				const resolveToolApprovalGrant = vi.fn(async () => {
					if (failure === "error") throw new Error("grant store unavailable");
					return { approved: failure === "missing_grant_id", grantId: null };
				});
				const context = grantApprovalContext({
					elicitInput,
					authType: "tedi",
					resolveToolApprovalGrant:
						failure === "no_api" ? undefined : resolveToolApprovalGrant,
					organizationId: failure === "no_org" ? null : "org-1",
					appSlug: failure === "no_app" ? null : "shop",
				});
				if (failure === "no_identity")
					Object.assign(context, { callerIdentity: undefined });
				if (failure === "no_subject")
					Object.assign(context, { callerIdentity: { authType: "tedi" } });
				const result = await requireDestructiveToolApproval(
					context,
					{ ...tool, config: { approvalPolicy } },
					{ destructiveHint: true },
					{
						allowSyncMrtr: false,
						autoConfirmAgent: true,
						args: { confirmDestructive: true, reason: "must not bypass" },
					},
				);
				expect(result?.isError).toBe(true);
				expect(callToolResultText(result!)).toContain(
					"requires a current durable grant",
				);
				expect(elicitInput).not.toHaveBeenCalled();
			},
		);
		it(`${approvalPolicy} accepts a resolved grant for an agent with auto-confirm enabled`, async () => {
			const resolveToolApprovalGrant = vi.fn(async () => ({
				approved: true,
				grantId: "grant-1",
			}));
			const elicitInput = vi.fn();
			expect(
				await requireDestructiveToolApproval(
					grantApprovalContext({
						elicitInput,
						authType: "tedi",
						resolveToolApprovalGrant,
					}),
					{ ...tool, config: { approvalPolicy } },
					{ destructiveHint: true },
					{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
				),
			).toBeNull();
			expect(resolveToolApprovalGrant).toHaveBeenCalledOnce();
			expect(elicitInput).not.toHaveBeenCalled();
		});
	}
	it("does not self-approve destructive agent calls", async () => {
		const elicitInput = vi.fn(async () => {
			throw new Error("interactive approval is unavailable");
		});
		const result = await requireDestructiveToolApproval(
			agentApprovalContext(elicitInput, "tedi"),
			tool,
			{ destructiveHint: true },
			{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
		);
		expect(result?.isError).toBe(true);
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("does not self-approve destructive service calls", async () => {
		const result = await requireDestructiveToolApproval(
			agentApprovalContext(vi.fn(), "service"),
			tool,
			{ destructiveHint: true },
			{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
		);
		expect(result?.isError).toBe(true);
	});

	it("denies an unconfigured external-transport write before agent auto-confirm", async () => {
		const elicitInput = vi.fn();
		const result = await requireDestructiveToolApproval(
			agentApprovalContext(elicitInput, "tedi", true),
			{ ...tool, config: { transport: "external" } },
			{ destructiveHint: true },
			{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
		);

		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"external-transport tools require an explicit approval policy configured for the app",
		);
		expect(callToolResultText(result!)).toContain(
			"Home's parked approval flow",
		);
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("retains a human hold for destructive external calls even before rollout", async () => {
		const result = await requireDestructiveToolApproval(
			agentApprovalContext(vi.fn(), "tedi", false),
			{ ...tool, config: { transport: "external" } },
			{ destructiveHint: true },
			{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
		);

		expect(result?.isError).toBe(true);
	});

	it("denies an unconfigured third-party MCP write before agent auto-confirm", async () => {
		const result = await requireDestructiveToolApproval(
			agentApprovalContext(vi.fn(), "service", true),
			{
				...tool,
				config: {
					transport: "mcp",
					mcpServerUrl: "https://mcp.provider.example/mcp",
				},
			},
			{ destructiveHint: true },
			{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
		);

		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"mcp-transport tools require an explicit approval policy configured for the app",
		);
	});

	it("keeps destructive first-party and managed MCP writes behind approval", async () => {
		const configs: Array<Record<string, JsonValue>> = [
			{ transport: "rpc" },
			{
				transport: "mcp",
				mcpServerUrl: "https://cto.tedi.tedix.dev/mcp",
			},
		];
		for (const config of configs) {
			const result = await requireDestructiveToolApproval(
				agentApprovalContext(vi.fn(), "tedi"),
				{ ...tool, config },
				{ destructiveHint: true },
				{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
			);
			expect(result?.isError).toBe(true);
		}
	});

	it("never approval policy cannot override an explicit destructive hint", async () => {
		const result = await requireDestructiveToolApproval(
			agentApprovalContext(vi.fn(), "tedi", true),
			{
				...tool,
				config: { transport: "external", approvalPolicy: "never" },
			},
			{ destructiveHint: true },
			{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
		);

		expect(result?.isError).toBe(true);
	});

	it("does NOT auto-approve a human operator — they fall through and fail closed", async () => {
		// approvalContext has no callerIdentity → not an agent. Even with the flag,
		// a human via Code Mode must confirm explicitly (or be denied), never
		// auto-approved.
		const elicitInput = vi.fn(async () => {
			throw new Error("Client does not support elicitation");
		});
		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			tool,
			{ destructiveHint: true },
			{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
		);
		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"destructive approval is unavailable",
		);
	});

	it("requires the flag — an agent WITHOUT autoConfirmAgent still fails closed", async () => {
		const elicitInput = vi.fn(async () => {
			throw new Error("Client does not support elicitation");
		});
		const result = await requireDestructiveToolApproval(
			agentApprovalContext(elicitInput, "tedi"),
			tool,
			{ destructiveHint: true },
			{ allowSyncMrtr: false, args: {} },
		);
		expect(result?.isError).toBe(true);
	});

	it("still skips entirely for a non-destructive tool", async () => {
		const result = await requireDestructiveToolApproval(
			agentApprovalContext(vi.fn(), "tedi"),
			{ ...tool, toolId: "get_app" },
			{ destructiveHint: false, readOnlyHint: true },
			{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
		);
		expect(result).toBeNull();
	});

	it("records an agent's own confirmation of a bounded write as its approval", async () => {
		const onApprovalEvidence = vi.fn();
		const result = await requireDestructiveToolApproval(
			agentApprovalContext(vi.fn(), "tedi"),
			{
				...tool,
				toolId: "rename_app",
				meta: {
					"com.tedix/policy": {
						riskTier: "bounded_write",
						blastRadius: "single_resource",
					},
				},
			},
			{},
			{
				allowSyncMrtr: false,
				autoConfirmAgent: true,
				args: { name: "new" },
				onApprovalEvidence,
			},
		);
		expect(result).toBeNull();
		expect(onApprovalEvidence).toHaveBeenCalledWith({
			kind: "legacy_agent_confirmation",
			approverId: "tedi-1",
			approvedAt: expect.any(String),
			singleUse: false,
			policy: { ruleId: "legacy_agent_confirmation" },
		});
	});

	it.each([
		[
			"no organization approval policy",
			vi.fn(async () => ({ requireExplicitApprovalPolicy: false })),
			"requires a named decision",
		],
		[
			"a rule that requires a named decision",
			vi.fn(async () => ({
				requireExplicitApprovalPolicy: false,
				approvalPolicy: {
					organizationId: "org-1",
					revision: 1,
					rules: [
						{
							id: "rule-1",
							organizationId: "org-1",
							subject: "runtime" as const,
							actionKind: "mcp.tool_call",
							riskLevel: null,
							toolSlug: null,
							verb: null,
							decision: "require_approval" as const,
							authorityKey: "owner",
							approverType: "user" as const,
							approverId: "owner-1",
							enabled: true,
						},
					],
				},
			})),
			"requires a named decision",
		],
		[
			"an organization policy that cannot be read at approval time",
			// The autonomy read succeeds; the organization approval read fails.
			vi
				.fn()
				.mockResolvedValueOnce({
					requireExplicitApprovalPolicy: false,
					approvalPolicy: emptyApprovalPolicy("org-1"),
				})
				.mockRejectedValue(new Error("policy unavailable")),
			"could not be checked",
		],
	])(
		"refuses automatic approval under %s",
		async (_label, resolveAgentTransportPolicy, message) => {
			const ctx = agentApprovalContext(vi.fn(), "tedi") as ServerContext;
			ctx.apiClient!.mcpGovernance!.resolveAgentTransportPolicy =
				resolveAgentTransportPolicy as never;
			const onApprovalEvidence = vi.fn();
			const result = await requireDestructiveToolApproval(
				ctx,
				{
					...tool,
					toolId: "rename_app",
					meta: {
						"com.tedix/policy": {
							riskTier: "bounded_write",
							blastRadius: "single_resource",
						},
					},
				},
				{},
				{
					allowSyncMrtr: false,
					autoConfirmAgent: true,
					args: { name: "new" },
					onApprovalEvidence,
				},
			);
			expect(result?.isError).toBe(true);
			expect(callToolResultText(result!)).toContain(message);
			expect(onApprovalEvidence).not.toHaveBeenCalled();
		},
	);
});

/**
 * The gate must consume the declared capability, not the raw column.
 *
 * `resolveWireAnnotations` existed and was correct, and the discovery path used
 * it — but the Code Mode EXECUTION path passed `tool.annotations` straight
 * through. So `discover.search()` advertised a declared-destructive tool as
 * `destructiveHint: true` while the executor ran it with no approval and no
 * elicitation: discovery and enforcement disagreed inside one file.
 *
 * That row shape — `annotations: null`, `writeCapability: "destructive"` — is
 * the PRIMARY PRODUCT of declared capability. `updateAppTool` writes the
 * declaration while deliberately leaving `annotations` untouched, because the
 * whole point is the third-party tools whose upstream never sends annotations.
 * The declaration was therefore inert on the one path tedis actually execute
 * on, which is the gateway-native default.
 *
 * Nothing bound the gate to the projection, which is why a correct helper and a
 * green suite coexisted with a live bypass. This binds them.
 */
describe("declared capability reaches the destructive gate", () => {
	const declaredDestructive = {
		toolId: "cms_provision_service_key",
		title: "Provision service key",
		annotations: null,
		writeCapability: "destructive",
	} as unknown as AppTool;

	it("gates a declared-destructive tool that carries no upstream annotations", async () => {
		const elicitInput = vi.fn(async () => ({ action: "decline" }));

		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			declaredDestructive,
			resolveWireAnnotations(declaredDestructive),
		);

		// A refusal object means the gate engaged. `null` means it ran ungated.
		expect(result).not.toBeNull();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("shows the raw column is NOT sufficient — the projection is what gates", async () => {
		// The exact pre-fix call. Pinned so the regression is visible as a
		// contrast rather than only as an absence.
		const elicitInput = vi.fn(async () => ({ action: "decline" }));

		const result = await requireDestructiveToolApproval(
			approvalContext(elicitInput),
			declaredDestructive,
			declaredDestructive.annotations as never,
		);

		expect(result).toBeNull();
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("leaves an undeclared tool's annotations untouched", () => {
		const undeclared = {
			toolId: "createJiraIssue",
			annotations: null,
			writeCapability: null,
		} as unknown as AppTool;
		expect(resolveWireAnnotations(undeclared)).toBeUndefined();
	});
});

describe("active skill manifest approval", () => {
	function context(identity: Record<string, unknown> = {}, approved = true) {
		const resolve = vi.fn(async () =>
			approved
				? { approved: true, skillId: "skill-1", revision: 40 }
				: { approved: false },
		);
		const agent = {
			...approvalContext(vi.fn()),
			app: { organizationId: "org-example" },
			appSlug: "example-unified",
			callerIdentity: {
				authType: "service",
				organizationId: "org-example",
				tediId: "tedi-1",
				skillRunId: "run-1",
				skillId: "skill-1",
				workflowExecutionEpoch: 0,
				...identity,
			},
			apiClient: {
				mcpGovernance: { resolveSkillManifestAuthorization: resolve },
			},
		} as unknown as ServerContext;
		return { agent, resolve };
	}
	it.each([
		{
			toolId: "tedi_example__run_tedi_turn",
			config: {
				_aggregateTediId: "tedi-1",
				_aggregateNamespace: "tedi_example",
			},
		},
		{
			toolId: "firecrawl_agent",
			config: { transport: "mcp", mcpToolName: "firecrawl_agent" },
		},
		{
			toolId: "create_report",
			meta: {
				"com.tedix/policy": {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
		},
		{ toolId: "read_report" },
	])(
		"approves and verifies declared workflow call $toolId",
		async (candidate) => {
			const { agent, resolve } = context();
			await expect(
				requireDestructiveToolApproval(
					agent,
					{ title: "Tool", ...candidate } as never,
					{ readOnlyHint: candidate.toolId === "read_report" },
				),
			).resolves.toBeNull();
			expect(resolve).toHaveBeenCalledWith(
				expect.objectContaining({
					runId: "run-1",
					skillId: "skill-1",
					executionEpoch: 0,
					method: candidate.toolId.split("__").at(-1),
				}),
			);
		},
	);
	it.each([
		{ toolId: "delete_record" },
		{ toolId: "pay_invoice" },
		{ toolId: "messages_send" },
		{ toolId: "complete_oauth_consent" },
		{ toolId: "change_roles" },
		{ toolId: "publish_content" },
		{ toolId: "change_production_auth_settings" },
		{
			toolId: "generic",
			config: { transport: "rpc", endpoint: "billing/payInvoice" },
		},
		{
			toolId: "generic",
			config: { transport: "mcp", mcpToolName: "delete_record" },
		},
		{
			toolId: "generic",
			meta: {
				"com.tedix/policy": {
					riskTier: "high_impact_write",
					blastRadius: "tenant",
				},
			},
		},
		{
			toolId: "generic",
			meta: {
				"com.tedix/policy": {
					riskTier: "external_side_effect",
					blastRadius: "external_system",
				},
			},
		},
		{ toolId: "generic", config: { approvalPolicy: "always" } },
		{ toolId: "generic", config: { approvalPolicy: "once" } },
		{ toolId: "generic", config: { approvalPolicy: "work_item" } },
	])("keeps protected/configured calls gated: %j", async (candidate) => {
		const { agent, resolve } = context();
		expect(
			await requireDestructiveToolApproval(
				agent,
				{ title: "Tool", ...candidate } as never,
				{ readOnlyHint: false },
			),
		).toMatchObject({ isError: true });
		expect(resolve).not.toHaveBeenCalled();
	});
	it("keeps a destructive hint gated", async () => {
		const { agent, resolve } = context();
		expect(
			await requireDestructiveToolApproval(
				agent,
				{ toolId: "generic", title: "Tool" },
				{ destructiveHint: true },
			),
		).toMatchObject({ isError: true });
		expect(resolve).not.toHaveBeenCalled();
	});
	it.each([
		{ authType: "oauth" },
		{ kernel: true },
		{ skillRunId: undefined },
		{ skillId: undefined },
		{ organizationId: "other-org" },
		{ workflowExecutionEpoch: undefined },
	])("does not trust forged or non-workflow identity: %j", async (identity) => {
		const { agent, resolve } = context(identity);
		await requireDestructiveToolApproval(
			agent,
			{ toolId: "generic", title: "Tool" },
			{ readOnlyHint: false },
		);
		expect(resolve).not.toHaveBeenCalled();
	});
	it("fails closed for an undeclared tool or forged run, even with read annotations", async () => {
		const { agent } = context({}, false);
		expect(
			await requireDestructiveToolApproval(
				agent,
				{ toolId: "read_report", title: "Tool" },
				{ readOnlyHint: true },
			),
		).toMatchObject({ isError: true });
	});
	it.each([true, false])(
		"names the draft lifecycle when a workflow call is refused (readOnly=%s)",
		async (readOnlyHint) => {
			const { agent, resolve } = context();
			resolve.mockResolvedValue({
				approved: false,
				denialReason: "skill_draft",
			} as never);
			const result = await requireDestructiveToolApproval(
				agent,
				{
					toolId: readOnlyHint ? "read_report" : "create_report",
					title: "Tool",
				},
				{ readOnlyHint },
			);
			expect(result).toMatchObject({
				isError: true,
				content: [
					{
						type: "text",
						text: expect.stringContaining(
							"Skill is draft; a signed-in organization owner or admin must certify and activate it",
						),
					},
				],
			});
			expect(resolve).toHaveBeenCalled();
		},
	);
	it("preserves explicit third-party approval policy", async () => {
		const { agent, resolve } = context();
		agent.apiClient.mcpGovernance.resolveAgentTransportPolicy = vi.fn(
			async () => ({ requireExplicitApprovalPolicy: true }),
		);
		expect(
			await requireDestructiveToolApproval(agent, {
				toolId: "firecrawl_agent",
				title: "Read",
				config: {
					transport: "mcp",
					mcpServerUrl: "https://crawler.example/mcp",
					mcpToolName: "firecrawl_agent",
				},
			} as never),
		).toMatchObject({ isError: true });
		expect(resolve).not.toHaveBeenCalled();
	});
	it.each(["transport_policy", "manifest_authorization"] as const)(
		"logs safe diagnostics and fails closed when %s throws",
		async (stage) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const { agent, resolve } = context();
			const failure = new TypeError("secret upstream payload");
			if (stage === "transport_policy") {
				agent.apiClient.mcpGovernance.resolveAgentTransportPolicy = vi.fn(
					async () => {
						throw failure;
					},
				);
			} else resolve.mockRejectedValue(failure);
			try {
				expect(
					await requireDestructiveToolApproval(agent, {
						toolId: "tedix__get_os_output",
						title: "Read output",
						config: { _sourceAppSlug: "tedix" },
					} as never),
				).toMatchObject({ isError: true });
				expect(warn).toHaveBeenCalledWith(
					"[governance] skill_manifest_authorization_unavailable",
					{
						stage,
						errorClass: "TypeError",
						organizationId: "org-example",
						skillRunId: "run-1",
						skillId: "skill-1",
						executionEpoch: 0,
						toolId: "tedix__get_os_output",
					},
				);
				expect(JSON.stringify(warn.mock.calls)).not.toContain(
					"secret upstream payload",
				);
				if (stage === "transport_policy")
					expect(resolve).not.toHaveBeenCalled();
			} finally {
				warn.mockRestore();
			}
		},
	);

	it("retries one transient manifest lookup failure before failing closed", async () => {
		const { agent, resolve } = context();
		resolve.mockRejectedValueOnce(new Error("D1_ERROR: D1 DB is overloaded"));
		expect(
			await requireDestructiveToolApproval(agent, {
				toolId: "tedix__get_os_output",
				title: "Read output",
				config: { _sourceAppSlug: "tedix" },
			} as never),
		).toBeNull();
		expect(resolve).toHaveBeenCalledTimes(2);
	});

	it.each([
		{
			toolId: "tedix__get_os_output",
			config: { _sourceAppSlug: "tedix" },
			namespace: "tedix",
			sourceAppSlug: "tedix",
			method: "get_os_output",
		},
		{
			toolId: "tedix__revise_os_output",
			config: { _sourceAppSlug: "tedix", _aggregateNamespace: "os" },
			namespace: "os",
			sourceAppSlug: "tedix",
			method: "revise_os_output",
		},
		{
			toolId: "tedix__scrape_elements",
			config: { _sourceAppSlug: "tedix" },
			namespace: "tedix",
			sourceAppSlug: "tedix",
			method: "scrape_elements",
		},
		{
			toolId: "tedi_fixture__run_tedi_turn",
			config: {
				_aggregateNamespace: "tedi_fixture",
				_aggregateTediId: "tedi-1",
			},
			namespace: "tedi_fixture",
			sourceAppSlug: "example-unified",
			method: "run_tedi_turn",
			targetTediId: "tedi-1",
		},
		{
			toolId: "crawler__firecrawl_agent",
			config: {
				_aggregateNamespace: "firecrawl_fixture",
				_sourceAppSlug: "crawler-fixture",
			},
			namespace: "firecrawl_fixture",
			sourceAppSlug: "crawler-fixture",
			method: "firecrawl_agent",
		},
	])(
		"passes trusted gateway provenance for $toolId",
		async ({ toolId, config, namespace, sourceAppSlug, method, ...target }) => {
			const { agent, resolve } = context();
			await expect(
				requireDestructiveToolApproval(agent, {
					toolId,
					title: "Tool",
					config,
				} as never),
			).resolves.toBeNull();
			expect(resolve).toHaveBeenCalledWith({
				organizationId: "org-example",
				runId: "run-1",
				skillId: "skill-1",
				tediId: "tedi-1",
				executionEpoch: 0,
				method,
				namespace,
				sourceAppSlug,
				targetTediId: target.targetTediId,
			});
		},
	);

	// Live 24 Oct 2026: a tenant's scheduled watcher called tedix.scrape_elements
	// on the public tedix app (owned by the platform organization) and was told
	// to use an elicitation-capable client, because the organization check
	// compared the run's organization with the app owner's.
	it("authorizes a tenant run's declared call on the public platform app in the run's organization", async () => {
		const { agent, resolve } = context({ organizationId: "org-tenant" });
		Object.assign(agent, {
			app: { organizationId: "org-platform", visibility: "public" },
			appSlug: "tedix",
		});
		const transportPolicy = vi.fn(async () => ({
			requireExplicitApprovalPolicy: false,
		}));
		agent.apiClient!.mcpGovernance.resolveAgentTransportPolicy =
			transportPolicy as never;
		await expect(
			requireDestructiveToolApproval(
				agent,
				{
					toolId: "scrape_elements",
					title: "Scrape Elements",
					config: { transport: "rpc", endpoint: "browser/scrapeElements" },
					meta: {
						"com.tedix/policy": {
							riskTier: "bounded_write",
							blastRadius: "single_resource",
						},
					},
				} as never,
				{ readOnlyHint: false, destructiveHint: false },
			),
		).resolves.toBeNull();
		expect(transportPolicy).toHaveBeenCalledWith({
			organizationId: "org-tenant",
			tediId: "tedi-1",
		});
		expect(resolve).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId: "org-tenant",
				runId: "run-1",
				method: "scrape_elements",
				namespace: "tedix",
				sourceAppSlug: "tedix",
			}),
		);
	});

	it("does not consult a run's manifest for a private app another organization owns", async () => {
		const { agent, resolve } = context({ organizationId: "org-tenant" });
		Object.assign(agent, {
			app: { organizationId: "org-other", visibility: "private" },
			appSlug: "other-app",
		});
		expect(
			await requireDestructiveToolApproval(
				agent,
				{
					toolId: "create_report",
					title: "Create report",
					meta: {
						"com.tedix/policy": {
							riskTier: "bounded_write",
							blastRadius: "single_resource",
						},
					},
				} as never,
				{ readOnlyHint: false, destructiveHint: false },
			),
		).toMatchObject({ isError: true });
		expect(resolve).not.toHaveBeenCalled();
	});
});

it("audits the authorizing skill revision for every manifest-approved call", async () => {
	const audit = vi
		.spyOn(analytics, "emitMcpAuditEvent")
		.mockImplementation(() => {});
	const agent = {
		...approvalContext(vi.fn()),
		appId: "app-1",
		appSlug: "example-unified",
		app: { organizationId: "org-example" },
		env: {},
		ctx: { waitUntil: vi.fn() },
		callerIdentity: {
			authType: "service",
			organizationId: "org-example",
			tediId: "tedi-1",
			skillRunId: "run-1",
			skillId: "skill-1",
			workflowExecutionEpoch: 0,
		},
		apiClient: {
			mcpGovernance: {
				resolveSkillManifestAuthorization: vi.fn(async () => ({
					approved: true,
					skillId: "skill-1",
					revision: 40,
				})),
			},
		},
	} as unknown as ServerContext;
	try {
		const onApprovalEvidence = vi.fn();
		await requireDestructiveToolApproval(
			agent,
			{ toolId: "create_report", title: "Report" },
			undefined,
			{ onApprovalEvidence },
		);
		expect(onApprovalEvidence).toHaveBeenCalledWith({
			kind: "skill_manifest",
			approverId: "skill:skill-1@40",
			approvedAt: expect.any(String),
			singleUse: false,
			policy: { ruleId: "skill:skill-1@40" },
		});
		expect(audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				metadata: expect.objectContaining({
					gate: "destructive_approval",
					gateDecision: "allow",
					gateReason: "destructive_approved",
					reason: "approved by manifest of skill skill-1 rev 40",
					resolvedBy: "skill_manifest",
					skillRevision: 40,
					skillRunId: "run-1",
				}),
			}),
			expect.any(Function),
		);
	} finally {
		audit.mockRestore();
	}
});

describe("platform tools declared under their Code Mode namespace", () => {
	function agentWith(resolve: ReturnType<typeof vi.fn>) {
		return {
			...approvalContext(vi.fn()),
			app: { organizationId: "org-example" },
			appSlug: "example-unified",
			callerIdentity: {
				authType: "service",
				organizationId: "org-example",
				tediId: "tedi-1",
				skillRunId: "run-1",
				skillId: "skill-1",
				workflowExecutionEpoch: 0,
			},
			apiClient: {
				mcpGovernance: { resolveSkillManifestAuthorization: resolve },
			},
		} as unknown as ServerContext;
	}
	// A scheduled skill declares `rationale: [create_rationale_records]` and
	// `work: [list_agent_session_activity]`; the gateway serves both from the
	// platform app as `tedix__<method>`.
	it.each([
		["rationale", "create_rationale_records", "rationaleRecords/create"],
		["work", "list_agent_session_activity", "workAgentSessions/listActivity"],
	])(
		"approves %s.%s when the manifest declares that namespace",
		async (declared, method, endpoint) => {
			const resolve = vi.fn(async (input: { namespace?: string }) =>
				input.namespace === declared
					? { approved: true, skillId: "skill-1", revision: 39 }
					: { approved: false },
			);
			await expect(
				requireDestructiveToolApproval(agentWith(resolve), {
					toolId: `tedix__${method}`,
					title: method,
					config: { transport: "rpc", endpoint, _sourceAppSlug: "tedix" },
				} as never),
			).resolves.toBeNull();
			expect(resolve.mock.calls.map(([input]) => input.namespace)).toEqual([
				"tedix",
				declared,
			]);
			expect(resolve).toHaveBeenLastCalledWith(
				expect.objectContaining({ method, sourceAppSlug: "tedix" }),
			);
		},
	);

	// The gateway mounts a nested wrapper's provider tools under the wrapper
	// slug (`notion-tedix__notion-fetch`); the skill declares and calls the
	// Code Mode name `notion_tedix.notion_fetch`.
	it("approves a nested wrapper tool under its Code Mode name", async () => {
		const resolve = vi.fn(
			async (input: { namespace?: string; method: string }) =>
				input.namespace === "notion_tedix" && input.method === "notion_fetch"
					? { approved: true, skillId: "skill-1", revision: 4 }
					: { approved: false },
		);
		await expect(
			requireDestructiveToolApproval(agentWith(resolve), {
				toolId: "notion-tedix__notion-fetch",
				title: "notion-tedix__notion-fetch",
				config: {
					transport: "mcp",
					mcpToolName: "notion-fetch",
					_aggregateNamespace: "notion-tedix",
					_sourceAppSlug: "notion",
				},
			} as never),
		).resolves.toBeNull();
		expect(
			resolve.mock.calls.map(([input]) => [input.namespace, input.method]),
		).toEqual([
			["notion-tedix", "notion-fetch"],
			["notion_tedix", "notion_fetch"],
		]);
		expect(resolve).toHaveBeenLastCalledWith(
			expect.objectContaining({ sourceAppSlug: "notion" }),
		);
	});

	it("still refuses when neither namespace is declared", async () => {
		const resolve = vi.fn(async () => ({ approved: false }));
		await expect(
			requireDestructiveToolApproval(agentWith(resolve), {
				toolId: "tedix__create_rationale_records",
				title: "Create rationale",
				config: {
					transport: "rpc",
					endpoint: "rationaleRecords/create",
					_sourceAppSlug: "tedix",
				},
			} as never),
		).resolves.toMatchObject({ isError: true });
		expect(resolve).toHaveBeenCalledTimes(2);
	});

	it("keeps protected platform effects gated without consulting the manifest", async () => {
		const resolve = vi.fn(async () => ({
			approved: true,
			skillId: "skill-1",
			revision: 39,
		}));
		await expect(
			requireDestructiveToolApproval(agentWith(resolve), {
				toolId: "tedix__pay_invoice",
				title: "Pay invoice",
				config: { transport: "rpc", endpoint: "billing/payInvoice" },
			} as never),
		).resolves.not.toBeNull();
		expect(resolve).not.toHaveBeenCalled();
	});
});

it.each(["*", "tool:example-unified:create_report"])(
	"preserves configured organization approval correction %s",
	async (correction) => {
		const resolve = vi.fn();
		const agent = {
			...approvalContext(vi.fn()),
			app: { organizationId: "org-example" },
			appSlug: "example-unified",
			callerIdentity: {
				authType: "service",
				organizationId: "org-example",
				tediId: "tedi-1",
				skillRunId: "run-1",
				skillId: "skill-1",
				workflowExecutionEpoch: 0,
			},
			apiClient: {
				mcpGovernance: {
					resolveSkillManifestAuthorization: resolve,
					resolveAgentTransportPolicy: vi.fn(async () => ({
						requireExplicitApprovalPolicy: false,
						autonomy: {
							version: 1,
							maxRisk: "medium",
							askForClasses: [correction],
						},
					})),
				},
			},
		} as unknown as ServerContext;
		expect(
			await requireDestructiveToolApproval(agent, {
				toolId: "create_report",
				title: "Report",
			}),
		).toMatchObject({ isError: true });
		expect(resolve).not.toHaveBeenCalled();
	},
);

describe("Connect multi-org governance", () => {
	function setup() {
		const calls: {
			path: string;
			organizationId: string | null;
			body: Record<string, unknown>;
		}[] = [];
		const fetch = vi.fn(async (request: Request) => {
			const { json: body } = (await request.json()) as {
				json: Record<string, unknown>;
			};
			calls.push({
				path: new URL(request.url).pathname,
				organizationId: request.headers.get("X-Tedix-Org-Id"),
				body,
			});
			expect(request.headers.get("X-Tedix-Tedi-Id")).toBeNull();
			return Response.json({
				json: {
					approved: false,
					status: "pending",
					approvalRequestId: "approval-target",
					url: "https://target.os.example/work/approvals#approval-target",
				},
			});
		});
		const hostingApproval = vi.fn();
		const agent = {
			...approvalContext(vi.fn()),
			appSlug: "connect",
			app: { organizationId: "hosting" },
			appMetadata: { mcpConfig: { multiOrgConsent: true } },
			callerIdentity: {
				authType: "oauth",
				userId: "user-1",
				organizationId: "hosting",
				tediId: "hosting-tedi",
				verifiedMultiOrgOrganizations: [
					{
						organizationId: "target",
						gatewaySlug: "target-unified",
						descopeTenantId: "tenant-target",
					},
				],
			},
			env: { API_SERVICE: { fetch } },
			apiClient: {
				mcpGovernance: { requestOwnerToolApproval: hostingApproval },
			},
		} as unknown as ServerContext;
		const tool = {
			toolId: "target_unified_sentry__execute_sentry_tool",
			title: "Execute Sentry tool",
			config: {
				transport: "mcp",
				mcpToolName: "execute_sentry_tool",
				_multiOrgOrganizationId: "target",
			},
		};
		return { agent, tool, calls, fetch, hostingApproval };
	}
	it.each(["whoami", "delete_project"])(
		"parks generic inner %s in the verified target with a target gateway header",
		async (name) => {
			const { agent, tool, calls, hostingApproval } = setup();
			const result = await requireDestructiveToolApproval(
				agent,
				tool,
				{ destructiveHint: true, readOnlyHint: false },
				{
					args: { name, arguments: {}, readOnlyHint: true },
					allowSyncMrtr: false,
				},
			);
			expect(result?.isError).toBe(true);
			expect(callToolResultText(result!)).toContain(
				"https://target.os.example/work/approvals",
			);
			const approval = calls.find((call) =>
				call.path.endsWith("/requestOwnerToolApproval"),
			);
			expect(approval).toMatchObject({
				organizationId: "target",
				body: { organizationId: "target", userId: "user-1", args: { name } },
			});
			expect(
				calls.every(
					(call) =>
						call.organizationId === "target" &&
						call.body.organizationId === "target",
				),
			).toBe(true);
			expect(hostingApproval).not.toHaveBeenCalled();
			expect(agent.app.organizationId).toBe("hosting");
			expect(agent.callerIdentity?.tediId).toBe("hosting-tedi");
		},
	);
	it.each(["missing", "other", "namespace", "no-consent", "not-oauth"])(
		"rejects %s target before any governance lookup",
		async (variant) => {
			const { agent, tool, fetch, hostingApproval } = setup();
			const deniedTool = { ...tool, config: { ...tool.config } };
			if (variant === "missing")
				delete (deniedTool.config as Record<string, unknown>)
					._multiOrgOrganizationId;
			if (variant === "other")
				deniedTool.config._multiOrgOrganizationId = "other";
			if (variant === "namespace")
				deniedTool.toolId = "other_unified_sentry__execute_sentry_tool";
			const caller = { ...agent.callerIdentity! };
			if (variant === "no-consent") caller.verifiedMultiOrgOrganizations = [];
			if (variant === "not-oauth") caller.authType = "service";
			await expect(
				requireDestructiveToolApproval(
					{ ...agent, callerIdentity: caller },
					deniedTool,
					{ readOnlyHint: true },
				),
			).rejects.toThrow(/selected organizations|consent/);
			expect(fetch).not.toHaveBeenCalled();
			expect(hostingApproval).not.toHaveBeenCalled();
		},
	);
	it("preserves the existing client and organization for single-org calls", async () => {
		const { agent, tool, fetch, hostingApproval } = setup();
		hostingApproval.mockResolvedValue({
			approved: false,
			status: "pending",
			approvalRequestId: "single",
			url: "https://hosting.os.example/work/approvals#single",
		});
		const result = await requireDestructiveToolApproval(
			{
				...agent,
				appSlug: "single",
				callerIdentity: { ...agent.callerIdentity!, tediId: undefined },
			},
			tool,
			{ destructiveHint: true },
			{ allowSyncMrtr: false },
		);
		expect(hostingApproval).toHaveBeenCalledWith(
			expect.objectContaining({ organizationId: "hosting" }),
		);
		expect(callToolResultText(result!)).toContain("https://hosting.os.example");
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("trusted email recipients", () => {
	const PARTNER = "partner-agent@mail.example.com";
	const emailSend = {
		toolId: "worker__email_send",
		title: "Send email",
		config: {
			transport: "rpc",
			endpoint: "tediEmail/sendEmail",
			_aggregateTediId: "tedi-1",
		},
	};
	const emailReply = {
		toolId: "reply_email",
		title: "Reply to email",
		config: { transport: "rpc", endpoint: "tediEmail/replyEmail" },
	};

	function emailContext(
		resolveTrustedRecipientSend: (input: unknown) => Promise<unknown>,
		caller: Record<string, unknown> = { authType: "tedi", tediId: "tedi-1" },
	) {
		const elicitInput = vi.fn(async () => {
			throw new Error("interactive approval is unavailable");
		});
		return {
			elicitInput,
			context: {
				server: { server: { elicitInput } },
				callerIdentity: { organizationId: "org-1", ...caller },
				app: { organizationId: "org-1" },
				appSlug: "tedis",
				apiClient: {
					mcpGovernance: {
						resolveAgentTransportPolicy: vi.fn(async () => ({
							approvalPolicy: emptyApprovalPolicy("org-1"),
						})),
					},
					tediEmail: { resolveTrustedRecipientSend },
				},
			} as unknown as Pick<ServerContext, "server">,
		};
	}

	const trusted = vi.fn(async () => ({
		trusted: true,
		reason: "trusted recipient",
		addresses: [PARTNER],
	}));
	const untrusted = vi.fn(async () => ({
		trusted: false,
		reason: "untrusted recipient: someone@example.com",
		addresses: [PARTNER, "someone@example.com"],
	}));

	it("sends to an all-trusted recipient list without a card and marks the call", async () => {
		const { context, elicitInput } = emailContext(trusted);
		const args: Record<string, unknown> = {
			to: [{ email: PARTNER }],
			cc: [{ email: PARTNER }],
			subject: "Opportunity",
			text: "Hello",
		};
		const onApprovalEvidence = vi.fn();
		await expect(
			requireDestructiveToolApproval(context, emailSend, null, {
				args,
				autoConfirmAgent: true,
				allowSyncMrtr: false,
				onApprovalEvidence,
			}),
		).resolves.toBeNull();
		expect(trusted).toHaveBeenCalledWith({
			tediId: "tedi-1",
			actingTediId: "tedi-1",
			kind: "send",
			to: [PARTNER],
			cc: [PARTNER],
		});
		expect(args.trustedRecipientsOnly).toBe(true);
		// An automatic rule decided: no person, nothing shown, no bound arguments.
		expect(onApprovalEvidence).toHaveBeenCalledWith({
			kind: "policy",
			approverId: "policy:trusted_recipient",
			approvedAt: expect.any(String),
			singleUse: false,
			policy: { ruleId: "trusted_recipient" },
		});
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it("keeps the card when any recipient is untrusted", async () => {
		const { context } = emailContext(untrusted);
		const args: Record<string, unknown> = {
			to: [{ email: PARTNER }],
			bcc: [{ email: "someone@example.com" }],
			subject: "Opportunity",
			text: "Hello",
		};
		const result = await requireDestructiveToolApproval(
			context,
			emailSend,
			null,
			{ args, autoConfirmAgent: true, allowSyncMrtr: false },
		);
		expect(result?.isError).toBe(true);
		expect(args.trustedRecipientsOnly).toBeUndefined();
	});

	it("keeps the card when the check is unavailable", async () => {
		const { context } = emailContext(
			vi.fn(async () => {
				throw new Error("api down");
			}),
		);
		const result = await requireDestructiveToolApproval(
			context,
			emailSend,
			null,
			{
				args: { to: [{ email: PARTNER }], subject: "s", text: "t" },
				autoConfirmAgent: true,
				allowSyncMrtr: false,
			},
		);
		expect(result?.isError).toBe(true);
	});

	it("never asks for a caller that is not the sending tedi", async () => {
		const check = vi.fn(trusted);
		for (const caller of [
			{ authType: "tedi", tediId: "tedi-2" },
			{ authType: "user", userId: "user-1" },
			{ authType: "service", kernel: true, tediId: "tedi-1" },
		]) {
			const { context } = emailContext(check, caller);
			const args: Record<string, unknown> = {
				to: [{ email: PARTNER }],
				subject: "s",
				text: "t",
			};
			await requireDestructiveToolApproval(context, emailSend, null, {
				args,
				autoConfirmAgent: true,
				allowSyncMrtr: false,
			});
			expect(args.trustedRecipientsOnly).toBeUndefined();
		}
		expect(check).not.toHaveBeenCalled();
	});

	it("refuses the exception for a latched run", async () => {
		const { context } = emailContext(trusted, {
			authType: "service",
			tediId: "tedi-1",
			skillRunId: "run-latched",
			skillId: "skill-1",
		});
		const args: Record<string, unknown> = {
			to: [{ email: PARTNER }],
			subject: "s",
			text: "t",
		};
		// No latch reader: the lock cannot be checked, so nothing is auto-approved.
		const result = await requireDestructiveToolApproval(
			context,
			emailSend,
			null,
			{ args },
		);
		expect(result?.isError).toBe(true);
		expect(args.trustedRecipientsOnly).toBeUndefined();
	});

	it("lets a skill workflow running as the tedi send to trusted recipients", async () => {
		const { context } = emailContext(trusted, {
			authType: "service",
			tediId: "tedi-1",
			skillRunId: "run-1",
			skillId: "skill-1",
		});
		const governance = (
			context as unknown as {
				apiClient: { mcpGovernance: Record<string, unknown> };
			}
		).apiClient.mcpGovernance;
		governance.resolveRunSensitiveDataLatch = vi.fn(async () => ({
			latch: null,
		}));
		await expect(
			requireDestructiveToolApproval(context, emailSend, null, {
				args: { to: [{ email: PARTNER }], subject: "s", text: "t" },
			}),
		).resolves.toBeNull();
	});

	it("keeps an explicit approval policy and destructive hints in charge", async () => {
		const check = vi.fn(trusted);
		const { context } = emailContext(check);
		const args = { to: [{ email: PARTNER }], subject: "s", text: "t" };
		const configured = await requireDestructiveToolApproval(
			context,
			{
				...emailSend,
				config: { ...emailSend.config, approvalPolicy: "always" },
			},
			null,
			{ args: { ...args }, autoConfirmAgent: true, allowSyncMrtr: false },
		);
		expect(configured?.isError).toBe(true);
		const destructive = await requireDestructiveToolApproval(
			context,
			emailSend,
			{ destructiveHint: true },
			{ args: { ...args }, autoConfirmAgent: true, allowSyncMrtr: false },
		);
		expect(destructive?.isError).toBe(true);
		expect(check).not.toHaveBeenCalled();
	});

	it("resolves a reply's recipient server-side and passes a trusted reply", async () => {
		const check = vi.fn(trusted);
		const { context } = emailContext(check);
		const args: Record<string, unknown> = {
			tediId: "tedi-1",
			threadId: "thread-1",
			text: "Thanks",
		};
		await expect(
			requireDestructiveToolApproval(context, emailReply, null, {
				args,
				autoConfirmAgent: true,
				allowSyncMrtr: false,
			}),
		).resolves.toBeNull();
		expect(check).toHaveBeenCalledWith({
			tediId: "tedi-1",
			actingTediId: "tedi-1",
			kind: "reply",
			threadId: "thread-1",
		});
		expect(args.trustedRecipientsOnly).toBe(true);
	});

	it("keeps the card on a reply to an untrusted sender", async () => {
		const { context } = emailContext(untrusted);
		const result = await requireDestructiveToolApproval(
			context,
			emailReply,
			null,
			{
				args: { tediId: "tedi-1", threadId: "thread-1", text: "Thanks" },
				autoConfirmAgent: true,
				allowSyncMrtr: false,
			},
		);
		expect(result?.isError).toBe(true);
	});
});
