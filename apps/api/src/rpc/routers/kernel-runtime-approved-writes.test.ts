import { auditEvents } from "@tedix/db/schema-pg/tables/access";
import {
	kernelConversations,
	kernelRuntimeRuns,
	kernelRuntimeEvents,
} from "@tedix/db/schema-pg/tables/kernel";
import {
	tediApprovalRequests,
	tediApprovalExecutionReceipts,
} from "@tedix/db/schema-pg/tables/tedis";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { env } from "cloudflare:workers";
import type { BaseContext } from "../orpc";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";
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
	"@tedix/db/queries/external-agent-identity/principal-reads",
	async (importOriginal) => ({
		...(await importOriginal<object>()),
		getExternalAgentPrincipal: externalAgentPrincipal,
	}),
);
// The write planner is stubbed here, so these cases choose no planning model.
vi.mock("./kernel/llm", async (importOriginal) => ({
	...(await importOriginal<typeof import("./kernel/llm")>()),
	configuredKernelPlanningModel: async () => null,
}));

/** The membership was read for this organization and sign-in subject. */
function expectMemberLookup(
	findMember: ReturnType<typeof vi.fn>,
	subject: string,
) {
	const { where } = findMember.mock.lastCall![0];
	expect(where.organizationId).toBe(ORG_ID);
	const person = where.RAW({ userId: sql.identifier("user_id") });
	expect(new PgDialect().sqlToQuery(person).params).toContain(subject);
}

describe("home approved-write layer (v1)", () => {
	afterEach(() => {
		kernelRuntimeTestHooks.setDelegateRunnerForTest(null);
		kernelRuntimeTestHooks.setKernelForTest(null);
		kernelRuntimeTestHooks.setKernelWriteProposalPlannerForTest(null);
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(null);
		setKernelToolResultRetainerForTest(null);
		externalAgentPrincipal.mockReset();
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
	const TRUSTED_TOOL = `${PROPOSAL.appSlug}:${PROPOSAL.toolName}`;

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
		db: Awaited<ReturnType<typeof createKernelRuntimeDb>>,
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
		db: Awaited<ReturnType<typeof createKernelRuntimeDb>>,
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

	async function approvedWrite(
		db: Awaited<ReturnType<typeof createKernelRuntimeDb>>,
		overrides: Partial<
			Parameters<typeof settleHomeToolWriteApproval>[1]["approval"]
		> = {},
	) {
		return {
			approval: {
				...((await db.read(tediApprovalRequests))[0] as Parameters<
					typeof settleHomeToolWriteApproval
				>[1]["approval"]),
				...overrides,
				status: "approved" as const,
			},
			status: "approved" as const,
		};
	}

	it("binds the pending approval to the stored call and Home run", async () => {
		const db = await createKernelRuntimeDb();
		const executor = vi.fn();
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
		const { result } = await enqueueWriteProposalTurn(db);

		const { appSlug, toolName, args } = PROPOSAL;
		expect(await db.read(tediApprovalRequests)).toMatchObject([
			{
				status: "pending",
				payload: {
					kind: "home_tool_write",
					organizationId: ORG_ID,
					homeRunId: result.run.id,
					appSlug,
					toolName,
					args,
				},
			},
		]);
		expect(result.run).toMatchObject({
			status: "requires_approval",
			metadata: {
				approvalRequestId: (await db.read(tediApprovalRequests))[0]?.id,
			},
		});
		expect(executor).not.toHaveBeenCalled();
	});

	it.each([
		["the signed-in person", {}, true],
		["a tedi carrying their id", { authType: "tedi", tediId: "tedi-1" }, false],
		["a tedi on their session", { tediId: "tedi-1" }, false],
		[
			"a service call carrying their id",
			{ authType: "service-binding", user: undefined },
			false,
		],
		[
			"a skill run on their session",
			{ headers: new Headers({ "X-Tedix-Skill-Run-Id": "run-1" }) },
			false,
		],
	] as const)(
		"records whether %s asked for the write",
		async (_name, caller, startedByPerson) => {
			const db = await createKernelRuntimeDb();
			await db.seedPersonChats("person-sub");
			const { result } = await enqueueWriteProposalTurn(
				db,
				"home-write-1",
				PROPOSAL,
				{
					...createContext(db),
					authType: "user",
					user: { sub: "person-sub", permissions: ["os:run"] },
					tediScopes: ["tedis:write"],
					descopeUserId: "person-sub",
					...caller,
				} as BaseContext,
			);
			const [approval] = await db.read(tediApprovalRequests);
			const payload = approval?.payload as Record<string, unknown>;
			expect(payload.initiatedByUserId).toBe("person-sub");
			expect(payload.startedByPerson === true).toBe(startedByPerson);
			// A run restarted from its saved input keeps the same answer.
			const saved = result.run.metadata?.redriveInput as Record<
				string,
				unknown
			>;
			expect(saved.startedByPerson === true).toBe(startedByPerson);
		},
	);

	it.each([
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
				? await trustedPolicyDb(trustedTools)
				: await createKernelRuntimeDb();
			const executor = vi.fn();
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			const { result } = await enqueueWriteProposalTurn(
				db,
				"home-write-1",
				tool,
			);

			expect(executor).not.toHaveBeenCalled();
			expect(result.run.status).toBe("requires_approval");
			expect((await db.read(tediApprovalRequests))[0]?.status).toBe("pending");
		},
	);

	it.each([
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
			const db = await createKernelRuntimeDb();
			const approverContext: BaseContext = {
				...createContext(db, { userSub: "admin-approver" }),
				authType: "user",
				apiKey: undefined,
				userRole: "admin",
			};
			await enqueueWriteProposalTurn(db);
			const findMember = withInitiatorMember(db, {
				role,
				status: "active",
				customPermissions,
			});
			const executor = vi.fn(async () => ({ ok: true as const, data: {} }));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			const approval = (await db.read(tediApprovalRequests))[0]!;
			await expect(
				settleHomeToolWriteApproval(
					approverContext,
					await approvedWrite(db, {
						resolvedBy,
						payload: {
							...(approval.payload as Record<string, never>),
							initiatedByUserId: "initiator-sub",
						},
					}),
				),
			).resolves.toBe("succeeded");
			expectMemberLookup(findMember, "initiator-sub");
			expect(executor).toHaveBeenCalledOnce();
			expect(executor).toHaveBeenCalledWith(
				expect.objectContaining({
					payload: expect.objectContaining({
						initiatedByUserId: "initiator-sub",
					}),
					approvedWorkResponderUserId: responder,
				}),
			);
		},
	);

	it.each([
		["approver", "removed", undefined],
		["approver", "downgraded", { role: "member", status: "active" }],
		["initiator", "suspended", { role: "member", status: "suspended" }],
		["initiator", "downgraded", { role: "viewer", status: "active" }],
	] as const)(
		"never executes a write after its %s was %s",
		async (principal, _change, member) => {
			const db = await createKernelRuntimeDb();
			const { context, result } = await enqueueWriteProposalTurn(db);
			const executor = vi.fn();
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			withInitiatorMember(db, member);
			const approval = (await db.read(tediApprovalRequests))[0]!;
			await expect(
				settleHomeToolWriteApproval(
					context,
					await approvedWrite(db, {
						resolvedBy: "user:approver-sub",
						payload: {
							...(approval.payload as Record<string, never>),
							initiatedByUserId:
								principal === "initiator" ? "initiator-sub" : null,
						},
					}),
				),
			).resolves.toBe("closed");

			expect(executor).not.toHaveBeenCalled();
			const run = (await db.read(kernelRuntimeRuns)).find(
				(row) => row.id === result.run.id,
			);
			expect(run).toMatchObject({
				status: "canceled",
				metadata: { approvalStatus: `${principal}_revoked` },
			});
		},
	);

	describe("a write an external agent started", () => {
		const AGENT_ID = "22222222-2222-4222-8222-222222222222";
		async function enqueueAgentTurn(
			db: Awaited<ReturnType<typeof createKernelRuntimeDb>>,
			runId: string,
		) {
			const context = {
				...createContext(db),
				externalAgentPrincipalId: AGENT_ID,
			} as BaseContext;
			return enqueueWriteProposalTurn(db, runId, PROPOSAL, context);
		}

		it("binds an agent-started write to the human approver and records the agent for redrive", async () => {
			const db = await createKernelRuntimeDb();
			const { context, result } = await enqueueAgentTurn(
				db,
				"home-write-agent",
			);
			expect(result.run.metadata).toMatchObject({
				redriveInput: { externalAgentPrincipalId: AGENT_ID },
			});
			externalAgentPrincipal.mockResolvedValue({
				status: "active",
				credentialBindingType: "api_key",
				credentialBindingId: "api-key-1",
			});
			const executor = vi.fn(async () => ({ ok: true as const, data: {} }));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			withInitiatorMember(db, { role: "admin", status: "active" });
			await expect(
				settleHomeToolWriteApproval(
					context,
					await approvedWrite(db, {
						resolvedBy: "user:approver-sub",
					}),
				),
			).resolves.toBe("succeeded");
			expect(externalAgentPrincipal).toHaveBeenCalledWith(expect.anything(), {
				organizationId: ORG_ID,
				principalId: AGENT_ID,
			});
			expect(executor).toHaveBeenCalledWith(
				expect.objectContaining({
					payload: expect.objectContaining({
						initiatedByUserId: null,
						initiatedByAgentPrincipalId: AGENT_ID,
					}),
					approvedByUserId: "approver-sub",
				}),
			);
		});

		it.each([
			["suspended", { status: "suspended", credentialBindingType: "api_key" }],
			["removed", null],
		])("never executes once the agent was %s", async (_label, principal) => {
			const db = await createKernelRuntimeDb();
			const { context } = await enqueueAgentTurn(db, "home-write-agent-off");
			externalAgentPrincipal.mockResolvedValue(principal);
			const executor = vi.fn();
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			await expect(
				settleHomeToolWriteApproval(context, await approvedWrite(db)),
			).resolves.toBe("closed");
			expect(executor).not.toHaveBeenCalled();
		});

		it("never executes once the agent's owning member loses Home access", async () => {
			const db = await createKernelRuntimeDb();
			const { context } = await enqueueAgentTurn(db, "home-write-agent-owner");
			externalAgentPrincipal.mockResolvedValue({
				status: "active",
				credentialBindingType: "owner_user",
				credentialBindingId: "owner-sub",
			});
			const findMember = withInitiatorMember(db, {
				role: "viewer",
				status: "active",
			});
			const executor = vi.fn();
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			await expect(
				settleHomeToolWriteApproval(context, await approvedWrite(db)),
			).resolves.toBe("closed");
			expectMemberLookup(findMember, "owner-sub");
			expect(executor).not.toHaveBeenCalled();
		});
	});

	it("keeps the retained write result when settlement rolls back and never redispatches", async () => {
		const db = await createKernelRuntimeDb();
		const { context } = await enqueueWriteProposalTurn(
			db,
			"home-write-append-fail",
		);
		const executor = vi.fn(async () => ({
			ok: true as const,
			data: { result: { id: "INV-DURABLE" } },
		}));
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
		const reference = {
			id: "f84355c3-e163-47d2-8097-d3d295e78169",
			sha256: "a".repeat(64),
			byteSize: 128,
			expiresAt: "2026-09-23T00:00:00.000Z",
		};
		setKernelToolResultRetainerForTest(async () => reference);
		const approved = await approvedWrite(db);
		const eventsBeforeSettlement = [...(await db.read(kernelRuntimeEvents))];
		db.controls.kernelEventInsertError = new Error("event append unavailable");

		await expect(settleHomeToolWriteApproval(context, approved)).resolves.toBe(
			"unknown",
		);

		const run = (await db.read(kernelRuntimeRuns)).find(
			(row) => row.id === "home-write-append-fail",
		);
		expect(run?.status).toBe("running");
		expect(run?.metadata).toMatchObject({
			kernelToolResultReference: reference,
			kernelWriteExecutedAt: expect.any(String),
		});
		expect(await db.read(kernelRuntimeEvents)).toEqual(eventsBeforeSettlement);
		expect(await db.read(tediApprovalExecutionReceipts)).toEqual([]);
		db.controls.kernelEventInsertError = null;
		await expect(settleHomeToolWriteApproval(context, approved)).resolves.toBe(
			"unknown",
		);
		expect(executor).toHaveBeenCalledOnce();
	});

	async function trustedPolicyDb(trustedTools: string[]) {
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
			const db = await createKernelRuntimeDb({ policyPackRows });
			const executor = vi.fn(async () => ({ ok: true as const, data: {} }));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			const { result } = await enqueueWriteProposalTurn(db, "platform-work", {
				...PROPOSAL,
				appSlug: "tedix-unified",
				toolName: "work.create_work_items",
				args: { title: "Follow up", projectId: "project-1" } as never,
			});
			// The approval row is the audit record either way.
			expect(await db.read(tediApprovalRequests)).toHaveLength(1);
			expect((await db.read(tediApprovalRequests))[0]).toMatchObject({
				status: allowed ? "approved" : "pending",
				resolvedBy: allowed ? "policy" : null,
			});
			expect(executor).toHaveBeenCalledTimes(allowed ? 1 : 0);
			expect(result.status).toBe(allowed ? "completed" : "requires_approval");
		},
	);

	it("records policy approval before executing a trusted low-risk write", async () => {
		const db = await trustedPolicyDb([TRUSTED_TOOL]);
		const executor = vi.fn(async () => {
			expect(await db.read(auditEvents)).toContainEqual(
				expect.objectContaining({
					actorId: "policy",
					action: "approval.approved",
					resourceId: (await db.read(tediApprovalRequests))[0]?.id,
				}),
			);
			return { ok: true as const, data: {} };
		});
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);

		const { result } = await enqueueWriteProposalTurn(db);

		expect(result.status).toBe("completed");
		expect(executor).toHaveBeenCalledOnce();
	});

	it("never executes a policy-approved write whose approval audit row failed", async () => {
		const db = await trustedPolicyDb([TRUSTED_TOOL]);
		db.controls.auditInsertErrorAction = "approval.approved";
		const executor = vi.fn();
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);

		const { result } = await enqueueWriteProposalTurn(db);

		expect(executor).not.toHaveBeenCalled();
		expect(result.status).toBe("requires_approval");
	});

	it.each([
		{ role: "member", allowed: false },
		{ role: "admin", allowed: true },
	] as const)(
		"session pre-authorization retains its control guard for $role",
		async ({ role, allowed }) => {
			const db = await createKernelRuntimeDb();
			// Operator pre-authorized this tool for the conversation via a prior run's
			// session allowlist — no org policy at all.
			await db.seed(kernelRuntimeRuns, [
				{
					id: "seed-grant",
					organizationId: ORG_ID,
					conversationId: "home:write",
					createdAt: "2020-01-01T00:00:00.000Z",
					metadata: {
						sessionWriteAllowlist: [TRUSTED_TOOL],
					},
				} as unknown as KernelRuntimeRunRow,
			]);
			await db.seed(kernelConversations, [
				{
					id: `${ORG_ID}:home:write`,
					organizationId: ORG_ID,
					conversationId: "home:write",
					lastMessageAt: "2020-01-01T00:00:00.000Z",
				},
			]);
			const executor = vi.fn(async () => ({ ok: true as const, data: {} }));
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);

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
			expect(executor).toHaveBeenCalledTimes(allowed ? 1 : 0);
			expect(result.status).toBe(allowed ? "completed" : "requires_approval");
		},
	);

	it("records a failed direct policy write with its execution receipt", async () => {
		const db = await trustedPolicyDb([TRUSTED_TOOL]);
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(async () => ({
			ok: false as const,
			error: "Provider rejected the payload",
		}));
		const { result } = await enqueueWriteProposalTurn(db);
		expect(result.status).toBe("failed");
		expect(result.assistantMessage.content).toContain(
			"Provider rejected the payload",
		);
		expect(await db.read(tediApprovalExecutionReceipts)).toMatchObject([
			{ outcome: "failed", observedError: { code: "provider_write_failed" } },
		]);
	});

	describe("respondApproval", () => {
		it("refuses a tedi principal on a parked write card", async () => {
			const db = await createKernelRuntimeDb();
			const { context, result } = await enqueueWriteProposalTurn(db);
			const executor = vi.fn();
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			// The owning tedi reaches the API through the MCP edge's service
			// binding with its own tedi id: a tedi never decides a Home write.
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
			});

			await expect(
				tediClient.respondApproval({
					runId: result.run.id,
					decision: "approve",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(executor).not.toHaveBeenCalled();
			expect((await db.read(tediApprovalRequests))[0]?.status).toBe("pending");
		});

		it("approves the stored call once and persists the receipt", async () => {
			const db = await createKernelRuntimeDb();
			const { client, context, result } = await enqueueWriteProposalTurn(db);
			const runId = result.run.id;
			const { appSlug, toolName, args, homeRunId } = (
				await db.read(tediApprovalRequests)
			)[0]!.payload as {
				appSlug: string;
				toolName: string;
				args: Record<string, unknown>;
				homeRunId: string;
			};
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

			const approval = (await db.read(tediApprovalRequests))[0]!;
			expect(approval).toMatchObject({
				status: "approved",
				resolvedBy: "api-key-1",
				resolution: "ship it",
			});
			expect(executor).toHaveBeenCalledWith(
				expect.objectContaining({
					approvedByUserId: undefined,
					approvedWorkResponderUserId: undefined,
					payload: expect.objectContaining({
						kind: "home_tool_write",
						appSlug,
						toolName,
						args,
						homeRunId,
					}),
				}),
			);
			expect(await db.read(auditEvents)).toContainEqual(
				expect.objectContaining({
					action: "approval.approved",
					resourceId: approval.id,
					actorId: "api-key-1",
					actorType: "api_key",
				}),
			);
			expect(run).toMatchObject({
				status: "completed",
				metadata: {
					kernelWriteExecutionId: "INV-9",
					kernelEvidence: { data: { id: "INV-9", status: "draft" } },
				},
			});

			await expect(
				client.respondApproval({ runId, decision: "approve" }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(
				settleHomeToolWriteApproval(context, await approvedWrite(db)),
			).resolves.toBe("succeeded");
			expect(executor).toHaveBeenCalledOnce();
			expect(await db.read(tediApprovalExecutionReceipts)).toMatchObject([
				{ approvalRequestId: approval.id, outcome: "succeeded" },
			]);
		});

		it("rejects a write and prevents late approval from executing it", async () => {
			const db = await createKernelRuntimeDb();
			await db.seedPersonChats("operator-1");
			const runId = "home-write-1";
			const operator = {
				...createContext(db, { userSub: "operator-1" }),
				authType: "user" as const,
				apiKey: undefined,
				userRole: "admin" as const,
			};
			const { context } = await enqueueWriteProposalTurn(
				db,
				runId,
				PROPOSAL,
				operator,
			);
			const executor = vi.fn();
			kernelRuntimeTestHooks.setKernelWriteExecutorForTest(executor);
			const lateApproval = await approvedWrite(db);

			// The approver decides without access to the asker's private chat.
			const client = createKernelRuntimeClient({
				...operator,
				user: { sub: "approver-2" } as BaseContext["user"],
			});
			const { run } = await client.respondApproval({
				runId,
				decision: "reject",
				note: "not now",
			});

			expect((await db.read(tediApprovalRequests))[0]).toMatchObject({
				status: "rejected",
				resolvedBy: "approver-2",
				resolution: "not now",
			});
			expect(await db.read(auditEvents)).toContainEqual(
				expect.objectContaining({
					action: "approval.rejected",
					resourceId: lateApproval.approval.id,
					actorId: "approver-2",
					actorType: "user",
				}),
			);
			expect(run.status).toBe("canceled");
			await expect(
				client.respondApproval({ runId, decision: "approve" }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await settleHomeToolWriteApproval(context, lateApproval);
			expect(executor).not.toHaveBeenCalled();
		});

		it("decision approve rewrites approval-held draft work orders into executable tasks", async () => {
			const source = `Prepare a CTO delegation work order. Do not dispatch CTO yet; park this for approval. The intended CTO task is to inspect docs and return one improvement.\n${"Task context. ".repeat(300)}\nAcceptance: never alter the independent oracle; preserve each merge parent.`;
			const db = await createKernelRuntimeDb();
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
							boundaries: [
								"Stay in-org",
								"Inspect documentation only",
								"Use read-only tools",
								"Keep source files intact",
								"Preserve the independent oracle",
								"Preserve each merge parent",
								"Keep internal data private",
								"Return one improvement",
							],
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
			expect(dispatch).toMatchObject({
				delegateToTediId: "tedi-cto-agent",
				metadata: { delegationWorkOrder: { status: "approved" } },
			});
			expect(dispatch?.content).not.toContain(
				"Output contract: Return: A parked pending-approval work item",
			);
			expect(dispatch?.content).toContain(source);
			expect(dispatch?.content).toContain(
				"Approval has already been granted for this delegation",
			);
		});
	});
});
