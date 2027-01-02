/**
 * "Try again" on an approved owner tool call whose first run failed on the
 * platform's side. The procedure runs the stored call once more through the
 * real settlement and the real Postgres claim; only the gateway executor and
 * the side ledgers are stubbed.
 */

import { tediApprovalRequests } from "@tedix/db/schema-pg/tables/tedis";
import { createRouterClient } from "@orpc/server";
import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import { consumeOwnerToolApproval } from "@tedix/db/queries/owner-tool-approvals/consumption";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { eq } from "drizzle-orm";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../test/core-postgres";
import { bindTestContexts } from "../test-context";

const mocks = vi.hoisted(() => ({
	insertAuditEvent: vi.fn(async () => ({}) as never),
	recordApprovalExecutionReceipt: vi.fn(async () => ({}) as never),
	getMemberByUserId: vi.fn(),
	getOrganizationById: vi.fn(),
	executor: vi.fn(),
}));
vi.mock("@tedix/auth/jwt", async (load) => {
	const jwt = await load<typeof import("@tedix/auth/jwt")>();
	return {
		...jwt,
		validateToken: async (...args: Parameters<typeof jwt.validateToken>) => {
			if (args[0] !== "tedi-test-token") return jwt.validateToken(...args);
			if (!args[1].allowTediJwt) throw new Error("Expected tedi JWT auth");
			return {
				entityType: "tedi",
				tediId: "T2",
				descopeUserId: "tedi-user-2",
				tedixRuntimeApiScopes: ["mcp:memory.admin"],
			};
		},
	};
});
vi.mock("@tedix/db/queries/audit/write", () => ({
	insertAuditEvent: mocks.insertAuditEvent,
}));
vi.mock("@tedix/db/queries/approval-simulations", async (load) => ({
	...(await load<object>()),
	recordApprovalExecutionReceipt: mocks.recordApprovalExecutionReceipt,
}));
vi.mock("@tedix/db/queries/member-reads", async (load) => ({
	...(await load<object>()),
	getMemberByUserId: mocks.getMemberByUserId,
}));
vi.mock("@tedix/db/queries/organizations/records", async (load) => ({
	...(await load<object>()),
	getOrganizationById: mocks.getOrganizationById,
}));
vi.mock("../../services/learning-interaction-recorder", async (load) => ({
	...(await load<object>()),
	recordObservedLearningInteraction: vi.fn(),
}));
vi.mock("../../services/lesson-incremental-dispatch", () => ({
	startIncrementalLessons: vi.fn(),
}));

import { setOwnerToolExecutorForTest } from "./kernel/owner-tool-run";
import {
	runQueuedOwnerToolApprovals,
	settleOwnerToolCallApproval,
} from "./kernel/owner-tool-settle";
import { tediApprovalsContractRouter } from "./tedi-approvals";

const APPROVAL_ID = "11111111-1111-4111-8111-111111111111";
const FUTURE = "2030-01-01T00:00:00.000Z";
const QUEUED = {
	status: "queued",
	startedAt: "2026-10-31T10:00:00.000Z",
	nextAttemptAt: "2026-10-31T10:01:00.000Z",
};
const CALL = {
	initiatedByUserId: "owner-1",
	appSlug: "example-unified",
	toolId: "delete_skills",
	target: { transport: "rpc", endpoint: "skills/delete" },
	args: { id: "skill-1", confirmDestructive: true },
};

const TEDI_ID = "9a8b7c6d-5e4f-4a3b-9c8d-7e6f5a4b3c2d";

async function createFixture() {
	const { db } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-1", "org-2");
	await seedCoreTedi(db, "org-1", TEDI_ID);
	const env = {
		ENVIRONMENT: "test",
		MCP_URL: "https://mcp.example.test",
		MCP_SERVICE: { fetch: vi.fn() },
	} as unknown as CloudflareEnv;
	return { env, db };
}
type Fixture = Awaited<ReturnType<typeof createFixture>>;

const { apiKeyContext, userContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/tediApprovals/retryExecution",
	user: { permissions: ["os:approve"], sub: "admin-2" },
});

async function seedCall(
	fixture: Fixture,
	{
		id = APPROVAL_ID,
		payload = {},
		expiresAt = FUTURE,
		approved = true,
	}: {
		id?: string;
		payload?: Record<string, unknown>;
		expiresAt?: string;
		approved?: boolean;
	} = {},
) {
	await createApprovalRequest(fixture.db, {
		id,
		tediId: TEDI_ID,
		orgId: "org-1",
		actionType: "mcp.tool_call",
		description: "Run an approved tool",
		payload: {
			kind: "mcp_tool_call",
			fingerprint: "fp-1",
			...CALL,
			...payload,
		},
		createdAt: new Date().toISOString(),
		expiresAt,
	});
	if (!approved) return;
	await fixture.db
		.update(tediApprovalRequests)
		.set({ status: "approved", resolvedBy: "user:owner-1" })
		.where(eq(tediApprovalRequests.id, id));
}

async function seedFailedCall(
	fixture: Fixture,
	{
		execution = {
			status: "failed",
			startedAt: "2026-10-28T13:23:45.692Z",
			error: 'Tool "delete_skills" is no longer available on example-unified',
		},
		payload = {},
		expiresAt,
	}: {
		execution?: Record<string, unknown>;
		payload?: Record<string, unknown>;
		expiresAt?: string;
	} = {},
) {
	await seedCall(fixture, { expiresAt, payload: { execution, ...payload } });
}

function running(startedAt = new Date().toISOString()) {
	return { status: "running", startedAt };
}

function cutOff() {
	return running(new Date(Date.now() - 11 * 60_000).toISOString());
}

function ownerContext({ db, env }: Fixture, organizationId = "org-1") {
	return userContext({ db, env, organizationId });
}

function client(fixture: Fixture, organizationId?: string) {
	return createRouterClient(tediApprovalsContractRouter, {
		context: ownerContext(fixture, organizationId),
	});
}

async function storedExecution(fixture: Fixture, id = APPROVAL_ID) {
	return (await getApprovalRequestById(fixture.db, id))?.payload.execution;
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getMemberByUserId.mockResolvedValue({
		role: "owner",
		status: "active",
	});
	mocks.getOrganizationById.mockResolvedValue({ id: "org-1", slug: "example" });
	mocks.executor.mockResolvedValue({ ok: true, data: { success: true } });
	setOwnerToolExecutorForTest(mocks.executor);
});
afterEach(() => {
	vi.useRealTimers();
	setOwnerToolExecutorForTest(null);
});

describe("tediApprovals.resolve machine attribution", () => {
	it.each([
		{ actorType: "tedi", actorId: "tedi:T2" },
		{ actorType: "api_key", actorId: "key-1" },
	])(
		"records the $actorType resolver in the decision and audit",
		async ({ actorType, actorId }) => {
			const { db, env } = await createFixture();
			await createApprovalRequest(db, {
				id: APPROVAL_ID,
				orgId: "org-1",
				tediId: TEDI_ID,
				actionType: "tool_write",
				description: "Write a record",
				payload: { kind: "tool_write" },
				createdAt: new Date().toISOString(),
				expiresAt: FUTURE,
			});
			const context =
				actorType === "tedi"
					? {
							db,
							env,
							organizationId: "org-1",
							headers: new Headers({ Authorization: "Bearer tedi-test-token" }),
							url: new URL("https://api.tedix.test/rpc/tediApprovals/resolve"),
						}
					: apiKeyContext({ db, env, scopes: ["mcp:memory.admin"] });
			const { resolve } = createRouterClient(tediApprovalsContractRouter, {
				context,
			});
			const result = await resolve({ id: APPROVAL_ID, status: "rejected" });

			expect(result.resolvedBy).toBe(actorId);
			expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
				db,
				expect.objectContaining({
					action: "approval.rejected",
					resourceId: APPROVAL_ID,
					actorId,
					actorType,
				}),
			);
		},
	);
});

it.each([
	{ transport: "mcp", providerId: "example", mcpToolName: "unlink_document" },
	{ transport: "external", endpoint: "Voucher/:voucherId/resetToOpen" },
])(
	"binds $transport provider review to the exact stored call and settles it once",
	async (target) => {
		const fixture = await createFixture();
		const isRest = target.transport === "external";
		await seedCall(fixture, {
			approved: false,
			payload: {
				target,
				toolId: isRest ? "voucher_reset_to_open" : "unlink_document",
				args: isRest ? { voucherId: 101 } : { documentId: "document-before" },
				requestingTedi: { tediId: TEDI_ID },
			},
		});
		const asReviewer = (permissions: string[]) =>
			createRouterClient(tediApprovalsContractRouter, {
				context: userContext({ ...fixture, permissions }),
			});
		const member = asReviewer(["tedis:read", "integrations:manage"]);
		const owner = asReviewer([
			"tedis:read",
			"integrations:manage",
			"os:approve",
		]);
		const { providerReviewHash } = await owner.getById({ id: APPROVAL_ID });
		expect(providerReviewHash).toMatch(/^sha256:/);
		expect(
			(await member.getById({ id: APPROVAL_ID })).providerReviewHash,
		).toBeUndefined();
		const decide = (hash: string | undefined) => ({
			id: APPROVAL_ID,
			status: "approved" as const,
			expectedCanonicalInputHash: hash,
		});
		await expect(
			member.resolve(decide(providerReviewHash)),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});

		const row = (await getApprovalRequestById(fixture.db, APPROVAL_ID))!;
		const args = isRest
			? { voucherId: 102 }
			: { documentId: "document-current" };
		await fixture.db
			.update(tediApprovalRequests)
			.set({ payload: { ...row.payload, args } })
			.where(eq(tediApprovalRequests.id, APPROVAL_ID));
		await expect(
			owner.resolve(decide(providerReviewHash)),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.executor).not.toHaveBeenCalled();

		const fresh = await owner.getById({ id: APPROVAL_ID });
		expect(fresh.providerReviewHash).toMatch(/^sha256:/);
		expect(fresh.providerReviewHash).not.toBe(providerReviewHash);
		const result = await owner.resolve(decide(fresh.providerReviewHash));
		expect(result).toMatchObject({
			status: "approved",
			payload: { execution: { status: "executed" } },
		});
		await expect(
			owner.resolve(decide(fresh.providerReviewHash)),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.executor).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				approvalRequestId: APPROVAL_ID,
				payload: expect.objectContaining({ target, args }),
			}),
		);
	},
);

describe("tediApprovals.resolve workflow start", () => {
	it.each([true, false])(
		"records the approved run_workflow outcome without an approval workflow: success=%s",
		async (success) => {
			const fixture = await createFixture();
			const args = {
				skillId: "skill-1",
				confirmDestructive: true,
				reason: "Run skill",
			};
			await seedCall(fixture, {
				approved: false,
				payload: {
					initiatedByUserId: "admin-2",
					toolId: "tedix__run_workflow",
					target: { transport: "rpc", endpoint: "skills/runWorkflow" },
					args,
				},
			});
			mocks.executor.mockResolvedValueOnce(
				success
					? { ok: true, data: { runId: "run-1", status: "queued" } }
					: { ok: false, error: "Skill runtime unavailable", retryable: true },
			);
			const result = await client(fixture).resolve({
				id: APPROVAL_ID,
				status: "approved",
			});
			expect(result.workflowId).toBeNull();
			expect(mocks.executor).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					approvalRequestId: APPROVAL_ID,
					payload: expect.objectContaining({
						toolId: "tedix__run_workflow",
						args,
						target: { transport: "rpc", endpoint: "skills/runWorkflow" },
					}),
				}),
			);
			expect(await storedExecution(fixture)).toMatchObject(
				success
					? { status: "executed" }
					: {
							status: "failed",
							error: "Skill runtime unavailable",
							retryable: true,
						},
			);
			expect(mocks.recordApprovalExecutionReceipt).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining(
					success
						? {
								outcome: "succeeded",
								observedResult: expect.objectContaining({
									result: { runId: "run-1", status: "queued" },
								}),
							}
						: {
								outcome: "failed",
								observedError: expect.objectContaining({
									message: "Skill runtime unavailable",
								}),
							},
				),
			);
			await expect(
				client(fixture).resolve({ id: APPROVAL_ID, status: "approved" }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(mocks.executor).toHaveBeenCalledTimes(1);
		},
	);
});

describe("tediApprovals.retryExecution", () => {
	it("replays the stored call after retryable failures, but never after success", async () => {
		const fixture = await createFixture();
		await seedFailedCall(fixture);
		const { retryExecution } = client(fixture);
		mocks.executor.mockResolvedValueOnce({
			ok: false,
			error: "Provider tool call failed (transport)",
			retryable: true,
		});
		await retryExecution({ id: APPROVAL_ID });
		expect(await storedExecution(fixture)).toMatchObject({
			status: "failed",
			attempt: 2,
			retryable: true,
		});
		const result = await retryExecution({ id: APPROVAL_ID });
		expect(result.payload.execution).toMatchObject({
			status: "executed",
			attempt: 3,
			retriedBy: "admin-2",
		});
		await expect(retryExecution({ id: APPROVAL_ID })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(mocks.executor).toHaveBeenCalledTimes(2);
		expect(mocks.executor).toHaveBeenLastCalledWith(
			expect.objectContaining({
				approvalRequestId: APPROVAL_ID,
				payload: expect.objectContaining(CALL),
			}),
		);
	});

	it("leaves a live run alone and reclaims it only once when stale", async () => {
		vi.useFakeTimers();
		const fixture = await createFixture();
		await seedFailedCall(fixture, { execution: running() });
		const { dismissExecution, retryExecution } = client(fixture);
		await expect(retryExecution({ id: APPROVAL_ID })).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("running now"),
		});
		await expect(dismissExecution({ id: APPROVAL_ID })).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("keeps going"),
		});
		expect(mocks.executor).not.toHaveBeenCalled();

		vi.setSystemTime(Date.now() + 11 * 60_000);
		const outcomes = await Promise.allSettled([
			retryExecution({ id: APPROVAL_ID }),
			retryExecution({ id: APPROVAL_ID }),
		]);
		expect(outcomes.map(({ status }) => status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect(mocks.executor).toHaveBeenCalledTimes(1);
		expect(await storedExecution(fixture)).toMatchObject({
			status: "executed",
			attempt: 2,
		});
	});

	it("refuses a target rejection and an expired approval", async () => {
		const fixture = await createFixture();
		await seedFailedCall(fixture, {
			execution: {
				status: "failed",
				startedAt: "2026-10-28T13:23:45.692Z",
				error: "insufficient_scope: platform:admin",
				retryable: false,
			},
		});
		await expect(
			client(fixture).retryExecution({ id: APPROVAL_ID }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("request a new approval"),
		});

		const expired = await createFixture();
		await seedFailedCall(expired, {
			expiresAt: "2026-10-01T12:42:13.239Z",
		});
		await expect(
			client(expired).retryExecution({ id: APPROVAL_ID }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("window has passed"),
		});
		expect(mocks.executor).not.toHaveBeenCalled();
	});

	it.each(["retryExecution", "dismissExecution"] as const)(
		"%s requires an owner or admin of the approval's organization",
		async (procedure) => {
			const fixture = await createFixture();
			await seedFailedCall(fixture);
			await expect(
				client(fixture, "org-2")[procedure]({ id: APPROVAL_ID }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			mocks.getMemberByUserId.mockResolvedValueOnce({
				role: "member",
				status: "active",
			});
			await expect(
				client(fixture)[procedure]({ id: APPROVAL_ID }),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("owner or admin"),
			});
			expect(mocks.executor).not.toHaveBeenCalled();
			expect(await storedExecution(fixture)).not.toHaveProperty("dismissedAt");
		},
	);
});

describe("approved calls a retry cannot help", () => {
	it("can dismiss a consumed cut-off call without replaying it", async () => {
		const fixture = await createFixture();
		await seedFailedCall(fixture, {
			execution: cutOff(),
			payload: { consumedAt: "2026-10-28T13:23:46.000Z" },
		});
		const { dismissExecution, retryExecution } = client(fixture);
		await expect(retryExecution({ id: APPROVAL_ID })).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("may already have reached its target"),
		});
		await dismissExecution({ id: APPROVAL_ID });
		expect(await storedExecution(fixture)).toMatchObject({
			status: "running",
			dismissedBy: "admin-2",
		});
		expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
			fixture.db,
			expect.objectContaining({
				action: "approval.execution_dismissed",
				actorId: "admin-2",
				resourceId: APPROVAL_ID,
			}),
		);
		await expect(dismissExecution({ id: APPROVAL_ID })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(mocks.executor).not.toHaveBeenCalled();
	});

	it("leaves a requester-only failure to the requester without counting an attempt", async () => {
		const fixture = await createFixture();
		await seedFailedCall(fixture, {
			execution: {
				status: "failed",
				startedAt: "2026-10-28T13:23:45.692Z",
				error:
					"The requester must retry with a verified connections.execute grant; no provider call was made",
				retryable: true,
				attempt: 3,
			},
			payload: { target: { transport: "mcp", serverId: "notion" } },
		});
		await expect(
			client(fixture).retryExecution({ id: APPROVAL_ID }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("Only the agent that asked"),
		});
		expect(mocks.executor).not.toHaveBeenCalled();
		expect(await storedExecution(fixture)).toMatchObject({ attempt: 3 });
	});

	it("keeps a dismissed call out of manual retries and queue runs", async () => {
		const fixture = await createFixture();
		await seedFailedCall(fixture, { execution: QUEUED });
		const { dismissExecution, retryExecution } = client(fixture);
		await dismissExecution({ id: APPROVAL_ID });
		await expect(retryExecution({ id: APPROVAL_ID })).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("was dismissed"),
		});
		await runQueuedOwnerToolApprovals(ownerContext(fixture));
		expect(mocks.executor).not.toHaveBeenCalled();
	});
});

it("drains rate-limited approvals across competing queue ticks without replay", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-10-31T12:00:00.000Z"));
	const fixture = await createFixture();
	const context = ownerContext(fixture);
	const effects: string[] = [];
	let lastExecution: number | undefined;
	mocks.executor.mockImplementation(
		async ({ approvalRequestId }: { approvalRequestId: string }) => {
			if (lastExecution === Date.now()) {
				return {
					ok: false,
					error: "Tool rate limit exceeded. No side effect was executed.",
					retryable: true,
					rateLimitRetryAfterSeconds: 60,
				};
			}
			lastExecution = Date.now();
			const consumed = await consumeOwnerToolApproval(fixture.db, {
				id: approvalRequestId,
				organizationId: "org-1",
				fingerprint: approvalRequestId,
				now: new Date().toISOString(),
			});
			if (!consumed) return { ok: false, error: "Already consumed" };
			effects.push(approvalRequestId);
			return { ok: true, data: { success: true } };
		},
	);
	const ids = ["burst-1", "burst-2", "burst-3"];
	for (const id of ids) {
		await seedCall(fixture, { id, payload: { fingerprint: id, args: { id } } });
		const approval = (await getApprovalRequestById(fixture.db, id))!;
		await settleOwnerToolCallApproval(context, {
			approval,
			status: "approved",
		});
	}

	await runQueuedOwnerToolApprovals(context);
	expect(mocks.executor).toHaveBeenCalledTimes(3);
	for (const _ of [1, 2]) {
		vi.setSystemTime(Date.now() + 120_000);
		await Promise.all([
			runQueuedOwnerToolApprovals(context),
			runQueuedOwnerToolApprovals(context),
		]);
	}
	expect(mocks.executor).toHaveBeenCalledTimes(6);
	expect(effects.sort()).toEqual(ids);
	for (const id of ids) {
		expect(await storedExecution(fixture, id)).toMatchObject({
			status: "executed",
		});
	}
});

it.each(["expired", "revoked", "target failure", "consumed"])(
	"stops queued execution safely after %s",
	async (reason) => {
		const fixture = await createFixture();
		await seedFailedCall(fixture, {
			execution: QUEUED,
			expiresAt: reason === "expired" ? QUEUED.nextAttemptAt : FUTURE,
		});
		if (reason === "revoked")
			mocks.getMemberByUserId.mockResolvedValue({
				status: "inactive",
				role: "owner",
			});
		if (reason === "target failure")
			mocks.executor.mockResolvedValue({
				ok: false,
				error: "The target refused this call",
			});
		if (reason === "consumed")
			await consumeOwnerToolApproval(fixture.db, {
				id: APPROVAL_ID,
				organizationId: "org-1",
				fingerprint: "fp-1",
				now: "2026-10-31T10:02:00.000Z",
			});
		await runQueuedOwnerToolApprovals(ownerContext(fixture));
		expect(await storedExecution(fixture)).toMatchObject(
			reason === "consumed"
				? { status: "queued" }
				: { status: "failed", retryable: false },
		);
		expect(mocks.executor).toHaveBeenCalledTimes(
			reason === "target failure" ? 1 : 0,
		);
	},
);
