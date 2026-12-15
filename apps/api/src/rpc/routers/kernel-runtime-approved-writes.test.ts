import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { env } from "cloudflare:workers";
import type { BaseContext } from "../orpc";
import { kernelRuntimeTestHooks } from "./kernel-runtime/policy-normalization";
import { settleHomeToolWriteApproval } from "./kernel/write-approval-settlement";
import { setKernelToolResultRetainerForTest } from "./kernel/write-executor-hooks";

import {
	ORG_ID,
	NATIVE_EXECUTION_REQUIREMENT,
	type KernelRuntimeRunRow,
	createKernelRuntimeDb,
	createContext as createRuntimeContext,
	createKernelRuntimeClient,
} from "./__tests__/kernel-runtime-db";

function createContext(
	db: Parameters<typeof createRuntimeContext>[0],
	overrides?: Parameters<typeof createRuntimeContext>[1],
) {
	return createRuntimeContext(db, {
		...overrides,
		env: { TEDI_R2_BUCKET: env.R2_BUCKET, ...overrides?.env },
	});
}

const externalAgentPrincipal = vi.hoisted(() => vi.fn());
vi.mock(
	"@tedix/db/queries/external-agent-identity/principals",
	async (importOriginal) => ({
		...(await importOriginal<object>()),
		getExternalAgentPrincipal: externalAgentPrincipal,
	}),
);

describe("home approved-write layer (v1)", () => {
	afterEach(() => {
		kernelRuntimeTestHooks.setDelegateRunnerForTest(null);
		kernelRuntimeTestHooks.setKernelForTest(null);
		kernelRuntimeTestHooks.setKernelWriteProposalPlannerForTest(null);
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(null);
		setKernelToolResultRetainerForTest(null);
	});

	const WRITE_ROUTE = {
		routeKind: "propose_tool_write" as const,
		rationale: "Operator asked to create a Globex invoice.",
		risk: "medium" as const,
		confidence: 0.82,
		toolIntent: {
			appSlug: "globex",
			capability: "globex.invoices.create",
			connectionStatus: "connected" as const,
		},
	};

	const PROPOSAL = {
		appSlug: "globex-tedix",
		toolName: "globex__create_invoice",
		args: { amount: 100, customerName: "ACME" },
		reasoning: "create the requested invoice",
		riskTier: "low" as const,
	};

	function stubWriteKernel() {
		kernelRuntimeTestHooks.setKernelForTest(
			vi.fn(async () => ({
				assistantContent: "RECOMMEND:write",
				route: WRITE_ROUTE,
			})) as unknown as Parameters<
				typeof kernelRuntimeTestHooks.setKernelForTest
			>[0],
		);
	}

	// The initiator's membership as the settle path re-reads it.
	function withInitiatorMember(
		db: ReturnType<typeof createKernelRuntimeDb>,
		member?: { role: string; status: string; customPermissions?: string[] },
	) {
		const findFirst = vi.fn(async () =>
			member ? { ...member, organizationId: ORG_ID } : undefined,
		);
		(db as unknown as { query: unknown }).query = {
			organizationMembers: { findFirst },
		};
		return findFirst;
	}

	async function enqueueWriteProposalTurn(
		db: ReturnType<typeof createKernelRuntimeDb>,
		runId = "home-write-1",
		proposal = PROPOSAL,
		context = createContext(db),
	) {
		const client = createKernelRuntimeClient(context);
		stubWriteKernel();
		kernelRuntimeTestHooks.setKernelWriteProposalPlannerForTest(
			async () => proposal,
		);
		const result = await client.enqueueMessage({
			conversationId: "home:write",
			content: "create a globex invoice over 100 euros for ACME",
			idempotencyKey: runId,
		});
		return { context, client, result };
	}

	it.each([
		{ name: "no configured policy", tool: PROPOSAL },
		{
			name: "a different trusted tool",
			tool: PROPOSAL,
			trustedTools: ["other-app:create_thing"],
		},
		{
			name: "a destructive platform tool classified as low risk",
			tool: {
				...PROPOSAL,
				appSlug: "tedix-unified",
				toolName: "os.delete_os_output",
			},
		},
		{
			name: "a lookalike of a trusted platform tool",
			tool: {
				...PROPOSAL,
				appSlug: "tedix",
				toolName: "os.create_os_output_extra",
			},
		},
	])(
		"parks a write with $name without executing it",
		async ({ tool, trustedTools }) => {
			const db = trustedTools
				? trustedPolicyDb(trustedTools)
				: createKernelRuntimeDb();
			const executor = vi.fn();
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			const { result } = await enqueueWriteProposalTurn(
				db,
				"home-write-1",
				tool,
			);

			expect(executor).not.toHaveBeenCalled();
			expect(result.run).toMatchObject({
				status: "requires_approval",
				completedAt: null,
			});
			expect(db.approvals).toHaveLength(1);
			const approval = db.approvals[0];
			const call = {
				appSlug: tool.appSlug,
				toolName: tool.toolName,
				args: tool.args,
			};
			expect(approval).toMatchObject({
				status: "pending",
				resolvedBy: null,
				payload: {
					...call,
					kind: "home_tool_write",
					organizationId: ORG_ID,
					homeRunId: result.run.id,
				},
			});
			expect(result.run.metadata).toMatchObject({
				approvalRequestId: approval?.id,
				kernelWriteProposal: call,
			});
			expect(db.auditRows).toContainEqual(
				expect.objectContaining({
					action: "approval.requested",
					resourceId: approval?.id,
				}),
			);
			expect(db.auditRows).not.toContainEqual(
				expect.objectContaining({ action: "approval.approved" }),
			);
			const eventKinds = db.events
				.filter((event) => event.runId === result.run.id)
				.map((event) => event.kind);
			expect(eventKinds).toContain("approval.requested");
			expect(eventKinds).not.toContain("run.completed");
		},
	);

	it.each([
		{
			role: "member",
			resolvedBy: "admin-approver",
			responder: "admin-approver",
		},
		{ role: "member", resolvedBy: "policy", responder: "initiator-sub" },
		{
			role: "viewer",
			customPermissions: ["os:run"],
			resolvedBy: "admin-approver",
			responder: "admin-approver",
		},
	])(
		"runs as the $role initiator and attributes a $resolvedBy approval",
		async ({ role, customPermissions, resolvedBy, responder }) => {
			const db = createKernelRuntimeDb();
			const approverContext: BaseContext = {
				...createContext(db, { userSub: "admin-approver" }),
				authType: "user",
				apiKey: undefined,
				userRole: "admin",
			};
			const { result } = await enqueueWriteProposalTurn(db);
			const findMember = withInitiatorMember(db, {
				role,
				status: "active",
				customPermissions,
			});
			const executor = vi.fn(async () => ({ ok: true as const, data: {} }));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			const approval = db.approvals[0]!;
			await settleHomeToolWriteApproval(approverContext, {
				approval: {
					...approval,
					status: "approved",
					resolvedBy,
					payload: { ...approval.payload, initiatedByUserId: "initiator-sub" },
				},
				status: "approved",
			});
			expect(findMember).toHaveBeenCalledWith({
				where: { organizationId: ORG_ID, descopeUserId: "initiator-sub" },
			});
			expect(executor).toHaveBeenCalledOnce();
			expect(executor).toHaveBeenCalledWith(
				expect.objectContaining({
					payload: expect.objectContaining({
						initiatedByUserId: "initiator-sub",
					}),
					approvedWorkResponderUserId: responder,
				}),
			);
			expect(db.runs.find((run) => run.id === result.run.id)?.status).toBe(
				"completed",
			);
		},
	);

	it.each([
		["user:approver-sub", "approver-sub"],
		["approver-sub", "approver-sub"],
		["policy", undefined],
	])(
		"an agent-started write binds its receipt to the approving human (%s)",
		async (resolvedBy, approvedByUserId) => {
			const db = createKernelRuntimeDb();
			const { context } = await enqueueWriteProposalTurn(
				db,
				"home-write-agent",
			);
			const executor = vi.fn(async () => ({
				ok: true as const,
				data: { ok: true },
			}));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			const findMember = withInitiatorMember(db, {
				role: "admin",
				status: "active",
			});
			const approval = db.approvals[0];
			if (!approval) throw new Error("approval row missing");
			await settleHomeToolWriteApproval(context, {
				approval: {
					...approval,
					status: "approved",
					resolvedBy,
					payload: {
						...(approval.payload as Record<string, unknown>),
						initiatedByUserId: null,
					},
				},
				status: "approved",
			});
			expect(executor).toHaveBeenCalledOnce();
			expect(executor.mock.calls[0]?.[0]).toMatchObject({
				payload: { initiatedByUserId: null },
				approvedByUserId,
			});
			// The approver is re-checked at apply time; a policy resolution names
			// no human to check.
			if (approvedByUserId)
				expect(findMember).toHaveBeenCalledWith({
					where: { organizationId: ORG_ID, descopeUserId: approvedByUserId },
				});
			else expect(findMember).not.toHaveBeenCalled();
		},
	);

	it.each([
		["approver", "removed", undefined],
		["approver", "suspended", { role: "admin", status: "suspended" }],
		["approver", "downgraded", { role: "member", status: "active" }],
		["initiator", "removed", undefined],
		["initiator", "suspended", { role: "member", status: "suspended" }],
		["initiator", "downgraded", { role: "viewer", status: "active" }],
	] as const)(
		"never executes a write after its %s was %s",
		async (principal, _change, member) => {
			const db = createKernelRuntimeDb();
			const { context, result } = await enqueueWriteProposalTurn(db);
			const executor = vi.fn();
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			withInitiatorMember(db, member);
			const approval = db.approvals[0]!;
			await expect(
				settleHomeToolWriteApproval(context, {
					approval: {
						...approval,
						status: "approved",
						resolvedBy: "user:approver-sub",
						payload: {
							...approval.payload,
							initiatedByUserId:
								principal === "initiator" ? "initiator-sub" : null,
						},
					},
					status: "approved",
				}),
			).resolves.toBe("closed");

			expect(executor).not.toHaveBeenCalled();
			const run = db.runs.find((row) => row.id === result.run.id);
			expect(run).toMatchObject({
				status: "canceled",
				metadata: { approvalStatus: `${principal}_revoked` },
			});
			expect(run?.metadata).not.toHaveProperty("kernelWriteExecutedAt");
		},
	);

	describe("a write an external agent started", () => {
		const AGENT_ID = "22222222-2222-4222-8222-222222222222";
		async function enqueueAgentTurn(
			db: ReturnType<typeof createKernelRuntimeDb>,
			runId: string,
		) {
			const context = {
				...createContext(db),
				externalAgentPrincipalId: AGENT_ID,
			} as BaseContext;
			return enqueueWriteProposalTurn(db, runId, PROPOSAL, context);
		}

		it("records the starting agent through redrive and keeps the approver-bound receipt once", async () => {
			const db = createKernelRuntimeDb();
			const { context } = await enqueueAgentTurn(db, "home-write-agent");
			const approval = db.approvals[0];
			if (!approval) throw new Error("approval row missing");
			expect(approval.payload).toMatchObject({
				initiatedByUserId: null,
				initiatedByAgentPrincipalId: AGENT_ID,
			});
			expect(
				db.runs.find((row) => row.id === "home-write-agent")?.metadata,
			).toMatchObject({ redriveInput: { externalAgentPrincipalId: AGENT_ID } });
			externalAgentPrincipal.mockResolvedValue({
				status: "active",
				credentialBindingType: "api_key",
				credentialBindingId: "api-key-1",
			});
			const executor = vi.fn(async () => ({
				ok: true as const,
				data: { ok: true },
			}));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			withInitiatorMember(db, { role: "admin", status: "active" });
			const approved = {
				approval: {
					...approval,
					status: "approved" as const,
					resolvedBy: "user:approver-sub",
				},
				status: "approved" as const,
			};
			await settleHomeToolWriteApproval(context, approved);
			await settleHomeToolWriteApproval(context, approved);
			expect(externalAgentPrincipal).toHaveBeenCalledWith(expect.anything(), {
				organizationId: ORG_ID,
				principalId: AGENT_ID,
			});
			expect(executor).toHaveBeenCalledOnce();
			expect(executor.mock.calls[0]?.[0]).toMatchObject({
				payload: { initiatedByAgentPrincipalId: AGENT_ID },
				approvedByUserId: "approver-sub",
			});
		});

		it.each([
			["suspended", { status: "suspended", credentialBindingType: "api_key" }],
			["retired", { status: "retired", credentialBindingType: "api_key" }],
			["removed", null],
		])("never executes once the agent was %s", async (_label, principal) => {
			const db = createKernelRuntimeDb();
			const { context } = await enqueueAgentTurn(db, "home-write-agent-off");
			externalAgentPrincipal.mockResolvedValue(principal);
			const executor = vi.fn(async () => ({
				ok: true as const,
				data: { ok: true },
			}));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			const approval = db.approvals[0];
			if (!approval) throw new Error("approval row missing");
			await expect(
				settleHomeToolWriteApproval(context, {
					approval: { ...approval, status: "approved" },
					status: "approved",
				}),
			).resolves.toBe("closed");
			expect(executor).not.toHaveBeenCalled();
			const run = db.runs.find((row) => row.id === "home-write-agent-off");
			expect(run?.status).toBe("canceled");
			expect(run?.metadata).not.toHaveProperty("kernelWriteExecutedAt");
			expect(run?.metadata).toMatchObject({
				approvalStatus: "initiator_revoked",
			});
		});

		it.each([
			["removed", undefined],
			["suspended", { role: "owner", status: "suspended" }],
			["without Home access", { role: "viewer", status: "active" }],
		])(
			"never executes once the agent's owning member is %s",
			async (_, member) => {
				const db = createKernelRuntimeDb();
				const { context } = await enqueueAgentTurn(
					db,
					"home-write-agent-owner",
				);
				externalAgentPrincipal.mockResolvedValue({
					status: "active",
					credentialBindingType: "owner_user",
					credentialBindingId: "owner-sub",
				});
				const findMember = withInitiatorMember(db, member);
				const executor = vi.fn();
				kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
				const approval = db.approvals[0];
				if (!approval) throw new Error("approval row missing");
				await expect(
					settleHomeToolWriteApproval(context, {
						approval: { ...approval, status: "approved" },
						status: "approved",
					}),
				).resolves.toBe("closed");
				expect(findMember).toHaveBeenCalledWith({
					where: { organizationId: ORG_ID, descopeUserId: "owner-sub" },
				});
				expect(executor).not.toHaveBeenCalled();
			},
		);
	});

	it("keeps the retained write result when settlement rolls back and never redispatches", async () => {
		const db = createKernelRuntimeDb();
		const { context } = await enqueueWriteProposalTurn(
			db,
			"home-write-append-fail",
		);
		const executor = vi.fn(async () => ({
			ok: true as const,
			data: { result: { id: "INV-DURABLE" } },
		}));
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(
			executor as unknown as Parameters<
				typeof kernelRuntimeTestHooks.setKernelWriteExecutorForTest
			>[0],
		);
		const reference = {
			id: "f84355c3-e163-47d2-8097-d3d295e78169",
			sha256: "a".repeat(64),
			byteSize: 128,
			expiresAt: "2026-09-23T00:00:00.000Z",
		};
		setKernelToolResultRetainerForTest(async () => reference);
		const approval = db.approvals[0];
		if (!approval) throw new Error("approval row missing");
		const eventsBeforeSettlement = db.events;
		db.controls.kernelEventInsertError = new Error("event append unavailable");

		await expect(
			settleHomeToolWriteApproval(context, {
				approval: { ...approval, status: "approved" },
				status: "approved",
			}),
		).resolves.toBe("unknown");

		const run = db.runs.find((row) => row.id === "home-write-append-fail");
		expect(run?.status).toBe("running");
		expect(run?.metadata).toMatchObject({
			kernelToolResultReference: reference,
			kernelWriteExecutedAt: expect.any(String),
		});
		expect(db.events).toEqual(eventsBeforeSettlement);
		expect(db.approvalExecutionReceipts).toEqual([]);
		db.controls.kernelEventInsertError = null;
		await expect(
			settleHomeToolWriteApproval(context, {
				approval: { ...approval, status: "approved" },
				status: "approved",
			}),
		).resolves.toBe("unknown");
		expect(executor).toHaveBeenCalledOnce();
	});

	function trustedPolicyDb(trustedTools: string[]) {
		return createKernelRuntimeDb({
			policyPackRows: [
				{ definition: { governancePolicy: { writeTier: { trustedTools } } } },
			],
		});
	}

	it.each([
		{ policyPackRows: [], allowed: true },
		{
			policyPackRows: [
				{ definition: { governancePolicy: { autonomy: false } } },
			],
			allowed: false,
		},
	])(
		"a Work-item create with no trusted list runs under the platform default (opt-out: $allowed)",
		async ({ policyPackRows, allowed }) => {
			const db = createKernelRuntimeDb({ policyPackRows });
			const executor = vi.fn(async () => ({ ok: true as const, data: {} }));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			const { result } = await enqueueWriteProposalTurn(db, "platform-work", {
				...PROPOSAL,
				appSlug: "tedix-unified",
				toolName: "work.create_work_items",
				args: { title: "Follow up", projectId: "project-1" } as never,
			});
			// The approval row is the audit record either way.
			expect(db.approvals).toHaveLength(1);
			expect(db.approvals[0]).toMatchObject({
				status: allowed ? "approved" : "pending",
				resolvedBy: allowed ? "policy" : null,
			});
			expect(executor).toHaveBeenCalledTimes(allowed ? 1 : 0);
			expect(result.status).toBe(allowed ? "completed" : "requires_approval");
		},
	);

	it("records policy approval before executing a trusted low-risk write", async () => {
		const db = trustedPolicyDb(["globex-tedix:globex__create_invoice"]);
		const executor = vi.fn(async () => {
			expect(
				db.auditRows.some((row) => row.action === "approval.approved"),
			).toBe(true);
			expect(db.runs.find((row) => row.id === "home-write-1")?.status).toBe(
				"running",
			);
			expect(
				db.events.some(
					(row) =>
						row.runId === "home-write-1" && row.kind === "approval.requested",
				),
			).toBe(false);
			return { ok: true as const, data: { result: { id: "INV-AUTO" } } };
		});
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(
			executor as unknown as Parameters<
				typeof kernelRuntimeTestHooks.setKernelWriteExecutorForTest
			>[0],
		);

		const { result } = await enqueueWriteProposalTurn(db);

		// The audit row is still created — and auto-resolved by policy.
		expect(db.approvals).toHaveLength(1);
		const approval = db.approvals[0];
		expect(approval?.status).toBe("approved");
		expect(approval?.resolvedBy).toBe("policy");

		// Both audit events: the request and the policy-attributed approval.
		expect(db.auditRows).toContainEqual(
			expect.objectContaining({
				action: "approval.requested",
				resourceId: approval?.id,
			}),
		);
		expect(db.auditRows).toContainEqual(
			expect.objectContaining({
				actorId: "policy",
				action: "approval.approved",
				resourceId: approval?.id,
				metadata: expect.objectContaining({
					source: "kernelRuntime.autoResolveKernelWrite",
					resolverProvenance: "policy",
					autoResolveSource: "policy",
				}),
			}),
		);

		expect(executor).toHaveBeenCalledTimes(1);
		expect(db.approvalExecutionReceipts).toHaveLength(1);
		const run = db.runs.find((row) => row.id === "home-write-1");
		expect(run?.status).toBe("completed");
		expect(run?.outputMessageId).toBe(result.assistantMessage.id);
		expect(result.run.metadata).toMatchObject({
			kernelWriteApproval: {
				autoResolve: true,
				source: "policy",
				willAutoResolve: true,
			},
		});
	});

	it("never executes a policy-approved write whose approval audit row failed", async () => {
		const db = trustedPolicyDb(["globex-tedix:globex__create_invoice"]);
		db.controls.auditInsertErrorAction = "approval.approved";
		const executor = vi.fn(async () => ({ ok: true as const, data: {} }));
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);

		const { result } = await enqueueWriteProposalTurn(db);

		expect(executor).not.toHaveBeenCalled();
		expect(result.status).toBe("requires_approval");
		expect(db.runs.find((row) => row.id === "home-write-1")).toMatchObject({
			status: "requires_approval",
		});
		expect(
			db.runs.find((row) => row.id === "home-write-1")?.metadata,
		).not.toHaveProperty("kernelWriteExecutedAt");
	});

	it.each(["member", "admin", "owner"] as const)(
		"session pre-authorization retains its control guard for %s",
		async (role) => {
			const db = createKernelRuntimeDb();
			// Operator pre-authorized this tool for the conversation via a prior run's
			// session allowlist — no org policy at all.
			db.runs.push({
				id: "seed-grant",
				organizationId: ORG_ID,
				conversationId: "home:write",
				createdAt: "2020-01-01T00:00:00.000Z",
				metadata: {
					sessionWriteAllowlist: ["globex-tedix:globex__create_invoice"],
				},
			} as unknown as KernelRuntimeRunRow);
			const executor = vi.fn(async () => ({
				ok: true as const,
				data: { result: { id: "INV-SESSION" } },
			}));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(
				executor as unknown as Parameters<
					typeof kernelRuntimeTestHooks.setKernelWriteExecutorForTest
				>[0],
			);

			const context = {
				...createContext(db, { userSub: "operator-1" }),
				authType: "user" as const,
				apiKey: undefined,
				userRole: role,
			};
			const { result } = await enqueueWriteProposalTurn(
				db,
				"home-write-1",
				PROPOSAL,
				context,
			);
			if (role === "member") {
				expect(db.approvals[0]?.status).toBe("pending");
				expect(executor).not.toHaveBeenCalled();
				expect(result.status).toBe("requires_approval");
				return;
			}
			expect(db.approvals[0]?.status).toBe("approved");
			expect(db.approvals[0]?.resolvedBy).toBe("policy");
			expect(executor).toHaveBeenCalledTimes(1);
			expect(result.run.metadata).toMatchObject({
				kernelWriteApproval: { autoResolve: true, source: "session" },
			});
		},
	);

	it("records a failed direct policy write with its execution receipt", async () => {
		const db = trustedPolicyDb(["globex-tedix:globex__create_invoice"]);
		const executor = vi.fn(async () => ({
			ok: false as const,
			error: "Provider rejected the payload",
		}));
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
		const { result } = await enqueueWriteProposalTurn(db);
		expect(result.status).toBe("failed");
		expect(result.assistantMessage.content).toContain(
			"Provider rejected the payload",
		);
		expect(db.approvalExecutionReceipts).toHaveLength(1);
		expect(db.approvalExecutionReceipts[0]).toMatchObject({
			outcome: "failed",
			observedError: { code: "provider_write_failed" },
		});
		expect(db.events.some((row) => row.kind === "approval.requested")).toBe(
			false,
		);
		expect(db.events.some((row) => row.kind === "run.failed")).toBe(true);
		expect(executor).toHaveBeenCalledTimes(1);
	});

	it("a failed approved write lands as run.failed with the bounded upstream error", async () => {
		const db = createKernelRuntimeDb();
		const { context } = await enqueueWriteProposalTurn(db, "home-write-3");
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(
			vi.fn(async () => ({
				ok: false as const,
				error: "Provider rejected the invoice payload",
			})) as unknown as Parameters<
				typeof kernelRuntimeTestHooks.setKernelWriteExecutorForTest
			>[0],
		);

		const approval = db.approvals[0];
		if (!approval) throw new Error("approval row missing");
		await settleHomeToolWriteApproval(context, {
			approval: { ...approval, status: "approved" },
			status: "approved",
		});

		const run = db.runs.find((row) => row.id === "home-write-3");
		expect(run?.status).toBe("failed");
		expect(run?.metadata).toMatchObject({
			kernelWriteError: "Provider rejected the invoice payload",
		});
		expect(
			db.events.some(
				(event) =>
					event.kind === "run.failed" && event.runId === "home-write-3",
			),
		).toBe(true);
	});

	it("settle is a no-op for non home_tool_write approval payloads", async () => {
		const db = createKernelRuntimeDb();
		const context = createContext(db);
		const executor = vi.fn(async () => ({ ok: true as const, data: {} }));
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(
			executor as unknown as Parameters<
				typeof kernelRuntimeTestHooks.setKernelWriteExecutorForTest
			>[0],
		);
		await settleHomeToolWriteApproval(context, {
			approval: {
				id: "approval-other",
				tediId: "tedi-cto",
				orgId: ORG_ID,
				actionType: "workstation.attach",
				description: "x",
				payload: { source: "home.workstation_attach" },
				status: "approved",
				createdAt: "2026-06-10T08:00:00.000Z",
				expiresAt: "2026-06-11T08:00:00.000Z",
				resolvedAt: null,
				resolvedBy: null,
				resolution: null,
				workflowId: null,
			},
			status: "approved",
		});
		expect(executor).not.toHaveBeenCalled();
		expect(db.runs).toHaveLength(0);
	});

	describe("respondApproval — THE Home approval surface", () => {
		it("refuses a tedi principal on a parked write card", async () => {
			const db = createKernelRuntimeDb();
			await enqueueWriteProposalTurn(db, "home-write-tedi-1");
			const executor = vi.fn(async () => ({
				ok: true as const,
				data: { id: "INV-9", status: "draft" },
			}));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(
				executor as unknown as Parameters<
					typeof kernelRuntimeTestHooks.setKernelWriteExecutorForTest
				>[0],
			);
			// The owning tedi reaches the API through the MCP edge's service
			// binding with its own tedi id: a tedi never decides a Home write.
			const context = createContext(db);
			const tediClient = createKernelRuntimeClient({
				...context,
				apiKey: undefined,
				authType: undefined,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": ORG_ID,
					"X-Tedix-Tedi-Id": "tedi-cpo",
					"X-Tedix-Tedi-Scopes": "tedis:write tedis:read",
				}),
			} as unknown as BaseContext);

			await expect(
				tediClient.respondApproval({
					runId: "home-write-tedi-1",
					decision: "approve",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(executor).not.toHaveBeenCalled();
			expect(db.approvals[0]?.status).toBe("pending");
		});

		it("approves the stored call once and persists the receipt", async () => {
			const db = createKernelRuntimeDb();
			const runId = "home-write-respond-1";
			const { client, context } = await enqueueWriteProposalTurn(db, runId);
			const executor = vi.fn(async () => ({
				ok: true as const,
				data: { id: "INV-9", status: "draft" },
			}));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);

			await expect(
				client.respondApproval({
					runId,
					decision: "approve",
					delegateRecommendation: true,
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(executor).not.toHaveBeenCalled();
			const { run } = await client.respondApproval({
				runId,
				decision: "approve",
				note: "ship it",
			});

			const approval = db.approvals[0]!;
			expect(approval).toMatchObject({
				status: "approved",
				resolvedBy: "apikey",
				resolution: "ship it",
			});
			expect(executor).toHaveBeenCalledWith(
				expect.objectContaining({
					payload: expect.objectContaining({
						kind: "home_tool_write",
						appSlug: PROPOSAL.appSlug,
						toolName: PROPOSAL.toolName,
						args: PROPOSAL.args,
						homeRunId: runId,
					}),
				}),
			);
			expect(db.auditRows).toContainEqual(
				expect.objectContaining({
					action: "approval.approved",
					resourceId: approval.id,
				}),
			);
			expect(run).toMatchObject({
				status: "completed",
				metadata: {
					kernelWriteExecutionId: "INV-9",
					kernelEvidence: { data: { id: "INV-9", status: "draft" } },
				},
			});
			expect(db.events).toContainEqual(
				expect.objectContaining({
					kind: "message.completed",
					runId,
					payload: expect.objectContaining({
						metadata: expect.objectContaining({
							kernelWriteExecutionId: "INV-9",
						}),
					}),
				}),
			);
			expect(db.events).toContainEqual(
				expect.objectContaining({ kind: "run.completed", runId }),
			);

			await expect(
				client.respondApproval({ runId, decision: "approve" }),
			).rejects.toThrow(/already "approved"/);
			await settleHomeToolWriteApproval(context, {
				approval,
				status: "approved",
			});
			expect(executor).toHaveBeenCalledOnce();
		});

		it("rejects a write and prevents late approval from executing it", async () => {
			const db = createKernelRuntimeDb();
			const runId = "home-write-respond-2";
			const { client, context } = await enqueueWriteProposalTurn(db, runId);
			const executor = vi.fn();
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			const pending = db.approvals[0]!;

			const { run } = await client.respondApproval({
				runId,
				decision: "reject",
				note: "not now",
			});

			expect(db.approvals[0]).toMatchObject({
				status: "rejected",
				resolution: "not now",
			});
			expect(run.status).toBe("canceled");
			expect(db.events).toContainEqual(
				expect.objectContaining({ kind: "run.canceled", runId }),
			);
			await expect(
				client.respondApproval({ runId, decision: "approve" }),
			).rejects.toThrow(/already "rejected"/);
			await settleHomeToolWriteApproval(context, {
				approval: { ...pending, status: "approved" },
				status: "approved",
			});
			expect(executor).not.toHaveBeenCalled();
		});

		async function parkDelegationRecommendation(runId: string) {
			const db = createKernelRuntimeDb();
			const client = createKernelRuntimeClient(createContext(db));
			const delegateRunner = vi.fn(
				async (input: { childRunId: string; content: string }) => ({
					childConversationId: "agent:main:main",
					childRunId: input.childRunId,
					status: "queued" as const,
				}),
			);
			kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
			kernelRuntimeTestHooks.setKernelForTest(
				vi.fn(async () => ({
					assistantContent: "CPO owns this — want me to set up the hand-off?",
					route: {
						routeKind: "delegate_tedi" as const,
						rationale: "CPO owns product",
						risk: "low" as const,
						confidence: 0.9,
						effortClass: null,
						answer: null,
						targetTediId: "tedi-cpo",
						targetTediLabel: "CPO",
						toolIntent: null,
						workflowHint: null,
						clarifyingQuestion: null,
						evidenceExpectation: null,
					},
					delegation: {
						workOrder: {
							objective: "Review the roadmap",
							executionRequirement: NATIVE_EXECUTION_REQUIREMENT,
							outputContract: "Return a short summary",
							toolGuidance: ["Use the product scope"],
							boundaries: ["Stay in-org"],
							sourceContent: "Have CPO review the roadmap.",
							targetTediId: "tedi-cpo",
							targetTediLabel: "CPO",
						},
						decision: {
							canAutoDispatch: false,
							mode: "needs_approval",
							reason: "target not active",
						},
					},
				})) as unknown as Parameters<
					typeof kernelRuntimeTestHooks.setKernelForTest
				>[0],
			);

			await client.enqueueMessage({
				conversationId: "home:test",
				content: "Have CPO review the roadmap.",
				idempotencyKey: runId,
				metadata: { requiredProofKind: "code" },
			});
			return { db, client, delegateRunner };
		}

		it("decision approve on a Home delegation recommendation dispatches the target tedi by homeRunId", async () => {
			const { db, client, delegateRunner } = await parkDelegationRecommendation(
				"home-deleg-respond-approve-1",
			);

			expect(delegateRunner).not.toHaveBeenCalled();

			const result = await client.respondApproval({
				runId: "home-deleg-respond-approve-1",
				decision: "approve",
				note: "approved handoff",
			});

			expect(delegateRunner).toHaveBeenCalledTimes(1);
			expect(delegateRunner.mock.calls[0]?.[0]).toMatchObject({
				childRunId: "home-deleg-respond-approve-1:approved:tedi-cpo",
				delegateToTediId: "tedi-cpo",
			});
			expect(db.workItemRows).toHaveLength(1);
			expect(db.workAttemptRows).toHaveLength(1);
			const workItemId = db.workItemRows[0]?.id;
			expect(db.workItemRows[0]).toMatchObject({
				accountableOwnerId: "tedi-cpo",
				disposition: "accepted",
				metadata: {
					childRunId: expect.stringContaining(
						"home-deleg-respond-approve-1_approved_tedi-cpo",
					),
					homeRunId: "home-deleg-respond-approve-1",
					source: "kernelRuntime.directDelegation",
				},
			});
			expect(db.workAttemptRows[0]).toMatchObject({
				workItemId,
				executorId: "tedi-cpo",
				runtimeState: "running",
			});
			const delegateCall = delegateRunner.mock.calls[0]?.[0] as
				| { content: string; metadata: Record<string, unknown> }
				| undefined;
			expect(delegateCall?.metadata).toMatchObject({
				workItemId,
				requiredProofKind: "code",
			});
			expect(result.run).toMatchObject({
				id: "home-deleg-respond-approve-1",
				status: "queued",
				delegatedTediId: "tedi-cpo",
				childRunId: "home-deleg-respond-approve-1:approved:tedi-cpo",
				metadata: {
					workItemId,
					homeDelegation: {
						resolutionStatus: "approved",
						workOrder: { status: "approved" },
					},
					homeApprovedDispatch: {
						workItemId,
						source: "kernelRuntime.respondApproval",
					},
				},
			});
			expect(result.assignments).toEqual([]);

			await expect(
				client.respondApproval({
					runId: "home-deleg-respond-approve-1",
					decision: "approve",
				}),
			).rejects.toThrow(/already "approved"/);
			expect(delegateRunner).toHaveBeenCalledTimes(1);
		});

		it("decision approve rewrites approval-held draft work orders into executable tasks", async () => {
			const source = `Prepare a CTO delegation work order. Do not dispatch CTO yet; park this for approval. The intended CTO task is to inspect docs and return one improvement.\n${"Task context. ".repeat(300)}\nAcceptance: never alter the independent oracle; preserve each merge parent.`;
			const db = createKernelRuntimeDb();
			const client = createKernelRuntimeClient(createContext(db));
			const delegateRunner = vi.fn(
				async (input: {
					childRunId: string;
					content: string;
					delegateToTediId: string;
					metadata: { delegationWorkOrder?: Record<string, unknown> };
				}) => ({
					childConversationId: "agent:main:main",
					childRunId: input.childRunId,
					status: "queued" as const,
				}),
			);
			kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
			kernelRuntimeTestHooks.setKernelForTest(
				vi.fn(async () => ({
					assistantContent:
						"I prepared a delegation to CTO. It is not dispatched yet; approve this Home run to dispatch the work order.",
					route: {
						routeKind: "delegate_tedi" as const,
						rationale: "The operator asked for an approval-held delegation.",
						risk: "medium" as const,
						confidence: 0.9,
						effortClass: "single_read" as const,
						answer: null,
						targetTediId: "tedi-cto-agent",
						targetTediLabel: "CTO",
						toolIntent: null,
						workflowHint: null,
						clarifyingQuestion: null,
						evidenceExpectation:
							"A parked pending-approval work item for the CTO.",
					},
					delegation: {
						workOrder: {
							objective:
								"Deliver on this request for the operator: prepare a CTO delegation work order. Do not dispatch CTO yet; park this for approval.",
							executionRequirement: NATIVE_EXECUTION_REQUIREMENT,
							outputContract:
								"Return: A parked pending-approval work item for the CTO.",
							toolGuidance: ["Use the coding scope"],
							boundaries: ["Stay in-org"],
							sourceContent: source,
							targetTediId: "tedi-cto-agent",
							targetTediLabel: "CTO",
						},
						decision: {
							canAutoDispatch: false,
							mode: "needs_approval",
							reason: "operator explicitly held dispatch for approval",
						},
					},
				})) as unknown as Parameters<
					typeof kernelRuntimeTestHooks.setKernelForTest
				>[0],
			);

			await client.enqueueMessage({
				conversationId: "home:test",
				content: source,
				idempotencyKey: "home-deleg-held-approve-1",
			});

			await client.respondApproval({
				runId: "home-deleg-held-approve-1",
				decision: "approve",
				note: "approved parked CTO delegation",
			});

			const dispatch = delegateRunner.mock.calls[0]?.[0];
			expect(db.workItemRows).toHaveLength(1);
			expect(db.workAttemptRows).toHaveLength(1);
			expect(dispatch).toMatchObject({
				delegateToTediId: "tedi-cto-agent",
				metadata: {
					workItemId: db.workItemRows[0]?.id,
				},
			});
			expect(dispatch?.content).toContain(
				"Execute the intended delegated task now.",
			);
			expect(dispatch?.content).toContain(
				"Do not create another approval gate",
			);
			expect(dispatch?.content).toContain(
				"Return the completed delegated task result",
			);
			expect(dispatch?.content).not.toContain(
				"Output contract: Return: A parked pending-approval work item",
			);
			expect(dispatch?.metadata.delegationWorkOrder).toMatchObject({
				status: "approved",
				outputContract: expect.stringContaining(
					"Return the completed delegated task result",
				),
				sourceContent: expect.stringContaining("Approved Home delegation"),
			});
			expect(dispatch?.content).toContain(source);
			expect(dispatch?.metadata.delegationWorkOrder?.sourceContent).toContain(
				source,
			);
		});

		it("decision reject on a Home delegation recommendation cancels it without dispatching", async () => {
			const { db, client, delegateRunner } = await parkDelegationRecommendation(
				"home-deleg-respond-reject-1",
			);

			const result = await client.respondApproval({
				runId: "home-deleg-respond-reject-1",
				decision: "reject",
				note: "not now",
			});

			expect(delegateRunner).not.toHaveBeenCalled();
			expect(db.workItemRows).toHaveLength(0);
			expect(result.run).toMatchObject({
				id: "home-deleg-respond-reject-1",
				status: "canceled",
				metadata: {
					homeDelegation: {
						resolutionStatus: "rejected",
						workOrder: { status: "rejected" },
					},
				},
			});
			expect(result.assignments).toEqual([]);
		});
	});
});
