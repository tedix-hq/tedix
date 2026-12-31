import { describe, expect, it, vi } from "vite-plus/test";
import * as analytics from "./utils/analytics";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_META_KEY,
} from "@tedix/mcp-shared/protocol";
import {
	SKILL_CALL_APPROVAL_META_KEY,
	SKILL_CALL_APPROVAL_PENDING_META_KEY,
} from "@tedix/mcp-shared/tool-result";
import { callToolResultText } from "./governance";
import { requireDestructiveToolApproval } from "./destructive-approval";
import { textToolRequestBinding } from "./destructive-approval-schema";
import { buildApprovalInputRequest } from "./mrtr";
import { resolveWireAnnotations } from "./tool-registration-policy";
import type { AppTool } from "./server-context";
import type { ServerContext } from "./server-context";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";
import { retryOnceOnTransientFailure } from "./approval-caller-checks";
import { readApprovalPolicy } from "./approval-policy";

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

describe("destructive tool approval", () => {
	it("passes revision consent and its credential fence only for the verified workflow, and refuses after revocation", async () => {
		const resolve = vi.fn().mockResolvedValue({
			consent: {
				id: "consent-1",
				consentedBy: "owner-1",
				consentedAt: "2026-12-01T00:00:00.000Z",
				skillId: "skill-1",
				skillRevision: 7,
			},
			accountRevisionDigest: "a".repeat(64),
		});
		const graphTool = {
			id: "source-tool-1",
			toolId: "graph__write-cypher",
			title: "Write graph data",
			config: {
				transport: "mcp",
				mcpServerUrl: "https://graph.example.net/mcp",
				mcpToolName: "write-cypher",
				auth: { type: "connection", scope: "tenant", connectionId: "graph" },
			},
			annotations: { destructiveHint: true },
		};
		const agent = {
			...approvalContext(vi.fn()),
			env: {},
			appId: "graph-proxy-1",
			appSlug: "graph",
			app: { organizationId: "org-1" },
			callerIdentity: {
				authType: "service",
				organizationId: "org-1",
				tediId: "tedi-1",
				skillId: "skill-1",
				skillRunId: "run-1",
				workflowExecutionEpoch: 0,
			},
			apiClient: {
				mcpGovernance: {
					resolveAgentTransportPolicy: agentTransportPolicyStub(),
					resolveRunSensitiveDataLatch: vi
						.fn()
						.mockResolvedValue({ latch: null }),
					resolveSkillToolConsent: resolve,
				},
			},
		} as unknown as ServerContext;
		const onSkillConsentVerified = vi.fn();
		const onApprovalEvidence = vi.fn();
		const options = { onSkillConsentVerified, onApprovalEvidence };
		const httpTool = {
			...graphTool,
			writeCapability: "write" as const,
			config: {
				transport: "external",
				method: "POST",
				endpoint: "records",
				baseUrl: "https://provider.example",
				auth: graphTool.config.auth,
			},
			annotations: { readOnlyHint: false, destructiveHint: false },
		};
		const verified = vi.fn();
		const httpOptions = {
			onSkillConsentVerified: verified,
			extra: {
				_meta: { "com.tedix/expectedAnnotations": { destructive: true } },
			},
		};
		await expect(
			requireDestructiveToolApproval(
				agent,
				httpTool,
				httpTool.annotations,
				httpOptions,
			),
		).resolves.toBeNull();
		expect(verified).toHaveBeenCalledOnce();
		const denied = {
			...httpTool,
			config: { ...httpTool.config, approvalPolicy: "always" },
		};
		await requireDestructiveToolApproval(
			agent,
			denied,
			denied.annotations,
			httpOptions,
		);
		expect(verified).toHaveBeenCalledOnce();
		resolve.mockClear();
		await expect(
			requireDestructiveToolApproval(
				agent,
				graphTool,
				graphTool.annotations,
				options,
			),
		).resolves.toBeNull();
		expect(resolve).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId: "org-1",
				tediId: "tedi-1",
				skillId: "skill-1",
				runId: "run-1",
				executionEpoch: 0,
				toolId: "write-cypher",
			}),
		);
		expect(onSkillConsentVerified).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				revalidateSkillConsent: expect.any(Function),
				accountRevisionDigest: "a".repeat(64),
			}),
		);
		expect(onApprovalEvidence).toHaveBeenCalledWith(
			expect.objectContaining({
				approverId: "owner-1",
				policy: { ruleId: "consent-1" },
			}),
		);
		resolve.mockResolvedValue({
			consent: { id: "consent-1", revokedAt: "2026-12-02T00:00:00.000Z" },
		});
		const result = await requireDestructiveToolApproval(
			agent,
			graphTool,
			graphTool.annotations,
			options,
		);
		expect(result?.isError).toBe(true);
		expect(onSkillConsentVerified).toHaveBeenCalledTimes(1);

		// Without current consent, a run that can wait asks a person instead.
		const request = vi.fn();
		Object.assign(agent.apiClient.mcpGovernance, {
			requestSkillToolApproval: request,
		});
		Object.assign(agent.callerIdentity!, {
			workflowIdempotencyKey: `wfidem_${"c".repeat(64)}`,
			workflowStepName: "write-graph",
		});
		const args = { query: "MERGE (n) DETACH DELETE n", params: { space: "a" } };
		const call = (mode?: "park" | "resume") =>
			requireDestructiveToolApproval(agent, graphTool, graphTool.annotations, {
				...options,
				args,
				extra: { _meta: mode ? { [SKILL_CALL_APPROVAL_META_KEY]: mode } : {} },
			});
		const pending = {
			approvalRequestId: "33333333-3333-8333-8333-333333333333",
			url: "https://os.example.test/work",
		};
		expect((await call())?._meta).toBeUndefined();
		expect(request).not.toHaveBeenCalled();
		request.mockResolvedValue({ status: "pending", ...pending });
		for (const consent of [
			null,
			{ id: "consent-1", revokedAt: "2026-12-02T00:00:00.000Z" },
		]) {
			resolve.mockResolvedValue({ consent });
			await expect(call("park")).resolves.toMatchObject({
				isError: true,
				_meta: { [SKILL_CALL_APPROVAL_PENDING_META_KEY]: pending },
			});
		}
		expect(request).toHaveBeenCalledTimes(2);
		expect(request).toHaveBeenLastCalledWith(
			expect.objectContaining({
				args,
				runId: "run-1",
				callKey: `wfidem_${"c".repeat(64)}`,
				mountDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
				create: true,
			}),
		);
		request.mockResolvedValue({ status: "rejected", ...pending });
		const rejected = await call("resume");
		expect(rejected?.isError).toBe(true);
		expect(rejected?._meta).toBeUndefined();
		request.mockRejectedValue(new Error("api down"));
		expect((await call("resume"))?.isError).toBe(true);
		request.mockReset().mockResolvedValue({
			status: "approved",
			...pending,
			evidence: {
				approverId: "owner-1",
				approvedAt: "2026-12-03T00:00:00.000Z",
				presentedHash: "d".repeat(64),
			},
		});
		await expect(call("resume")).resolves.toBeNull();
		expect(request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ create: false }),
		);
		expect(onApprovalEvidence).toHaveBeenLastCalledWith(
			expect.objectContaining({
				approverId: "owner-1",
				approvalRequestId: pending.approvalRequestId,
				singleUse: true,
			}),
		);
		expect(onSkillConsentVerified).toHaveBeenCalledTimes(1);

		// A person's click cannot lift the lock set by a sensitive read.
		request.mockClear();
		vi.mocked(
			agent.apiClient.mcpGovernance.resolveRunSensitiveDataLatch,
		).mockRejectedValue(new Error("latch unavailable"));
		expect((await call("resume"))?.isError).toBe(true);
		expect(request).not.toHaveBeenCalled();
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

	it("audits a modern client's denial once when form elicitation is unavailable", async () => {
		const audit = vi
			.spyOn(analytics, "emitMcpAuditEvent")
			.mockImplementation(() => {});
		try {
			const result = await requireDestructiveToolApproval(
				{
					...approvalContext(vi.fn()),
					env: {} as CloudflareEnv,
					ctx: { waitUntil: vi.fn() } as unknown as ExecutionContext,
					appId: "app-1",
					app: {
						id: "app-1",
						name: "Test app",
						slug: "test-app",
						domain: "example.test",
						organizationId: "org-1",
					},
				},
				tool,
				{ destructiveHint: true },
				{
					extra: {
						_meta: {
							[MCP_PROTOCOL_VERSION_META_KEY]: MCP_MODERN_PROTOCOL_VERSION,
							[MCP_CLIENT_CAPABILITIES_META_KEY]: {},
						},
					},
				},
			);

			expect(result?.isError).toBe(true);
			expect(audit).toHaveBeenCalledExactlyOnceWith(
				expect.anything(),
				expect.objectContaining({
					toolName: tool.toolId,
					success: false,
					errorCode: "DESTRUCTIVE_GATE_DENIED",
					metadata: expect.objectContaining({
						governance: "destructive_denied",
						reason: "elicitation_unsupported_modern",
					}),
				}),
				expect.any(Function),
			);
		} finally {
			audit.mockRestore();
		}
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
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					requireExplicitApprovalPolicy,
				}),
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
		apiClient:
			input.resolveToolApprovalGrant || input.resolveWorkItemAuthorization
				? {
						mcpGovernance: {
							resolveAgentTransportPolicy: agentTransportPolicyStub({
								organizationId: input.organizationId ?? "org-1",
							}),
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

	it.each(["theme_deploy", "stage_theme", "get_theme_candidate", "media_list"])(
		"checks a scoped CMS %s using the server's site and verified runner session",
		async (action) => {
			const resolve = vi.fn(async () => authorized);
			const elicitInput = vi.fn();
			const ctx = {
				...grantApprovalContext({
					elicitInput,
					resolveWorkItemAuthorization: resolve,
				}),
				env: { CMS: {} } as CloudflareEnv,
				callerIdentity: {
					authType: "external_agent" as const,
					organizationId: "org-1",
					externalAgentPrincipalId: "agent",
					externalAgentSessionId: "session",
				},
			};
			const args =
				action === "get_theme_candidate"
					? {
							candidateId: `cms-12345678-1234-1234-1234-123456789012-e0-v1-s${"a".repeat(40)}`,
						}
					: action === "media_list"
						? {}
						: { sourceCommit: "a".repeat(40) };
			const result = await requireDestructiveToolApproval(
				ctx,
				{
					toolId: `cms_example__${action}`,
					title: action,
					config: {
						transport: "mcp",
						mcpServerUrl: "https://builder.tedix.dev/mcp",
						mcpToolName: action,
						_aggregateCmsSite: "example",
						approvalPolicies: { [`shop:cms_example__${action}`]: "work_item" },
					},
				},
				action === "media_list" || action === "get_theme_candidate"
					? { readOnlyHint: true }
					: { destructiveHint: action === "theme_deploy" },
				{ args },
			);
			expect(result).toBeNull();
			expect(resolve).toHaveBeenCalledWith(
				expect.objectContaining({
					args,
					subjectId: "agent",
					websiteCall: {
						site: "example",
						sessionId: "session",
						action,
					},
				}),
			);
			expect(elicitInput).not.toHaveBeenCalled();
		},
	);

	it.each<Record<string, unknown>>([
		{ _aggregateCmsSite: "tedix" },
		{ _forwardedQueryParams: { org: "tedix" } },
	])("keeps an owned site's publish gated for %o", (stamped) => {
		expect(
			readApprovalPolicy(grantApprovalContext({ elicitInput: vi.fn() }), {
				...publishTool,
				toolId: "renamed__content_publish",
				config: { ownedChannelPublish, ...stamped },
			}),
		).toBe("work_item");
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
});

describe("destructive tool approval — autonomous agent auto-confirm (Code Mode)", () => {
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
});

describe("approval lookup retry", () => {
	it.each([
		{ status: 403, retryable: true },
		{ status: 422 },
		new TypeError("Invalid lookup input"),
	])("rethrows %s after one lookup", async (error) => {
		const lookup = vi.fn().mockRejectedValue(error);

		await expect(retryOnceOnTransientFailure(lookup, 0)).rejects.toBe(error);
		expect(lookup).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ status: 503 },
		{ status: 429 },
		{ name: "MalformedResponseError", response: { status: 429 } },
		new Error("Network connection lost."),
		new DOMException("Lookup timed out", "TimeoutError"),
	])("retries %s once and propagates the second failure", async (error) => {
		const lookup = vi.fn().mockRejectedValue(error);

		await expect(retryOnceOnTransientFailure(lookup, 0)).rejects.toBe(error);
		expect(lookup).toHaveBeenCalledTimes(2);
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
	it("binds a reason-bridge approval to the run's synthesis session and mounted tedi", async () => {
		const { agent, resolve } = context({ workflowReasonTurn: true });
		const tool = {
			toolId: "owner__run_tedi_turn",
			title: "Run turn",
			config: {
				transport: "mcp",
				mcpToolName: "run_tedi_turn",
				_aggregateTediId: "tedi-1",
			},
		};
		const approve = (session_key: string) =>
			requireDestructiveToolApproval(
				agent,
				tool,
				{},
				{ args: { session_key } },
			);
		await expect(
			approve("workflow:synth:other:do:sum:1:r0"),
		).resolves.toMatchObject({ isError: true });
		expect(resolve).not.toHaveBeenCalled();
		await approve("workflow:synth:run-1:do:sum:1:r0");
		expect(resolve).toHaveBeenCalledWith(
			expect.objectContaining({
				reasonTurn: true,
				targetTediId: "tedi-1",
				method: "run_tedi_turn",
			}),
		);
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
					url: "https://target.os.example/work?tab=needs-you&type=approvals&approval=approval-target",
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
						resolveAgentTransportPolicy: agentTransportPolicyStub(),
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
});
