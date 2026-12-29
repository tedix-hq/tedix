import type { KernelGovernancePolicy } from "@tedix/api-contract/utils/kernel-write-approval";
import { createRouterClient, ORPCError } from "@orpc/server";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import {
	auditDeliveryOutbox,
	auditEvents,
	organizationMembers,
	organizations,
} from "@tedix/db/schema-pg/tables/access";
import {
	kernelRuntimeEvents,
	kernelRuntimeRuns,
} from "@tedix/db/schema-pg/tables/kernel";
import {
	runtimeSubmissions,
	tediApprovalRequests,
	tedis,
} from "@tedix/db/schema-pg/tables/tedis";
import { workItems } from "@tedix/db/schema-pg/tables/work";
import { and, eq } from "drizzle-orm";
import * as runQueries from "@tedix/db/queries/kernel-home-delegation-resume-dispatch";
import { workstationDispatchIdentity } from "../kernel/workstation-dispatch-identity";
import { predictAgentRunId } from "../kernel/runtime-shared";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { seedUnchecked } from "../../../../test/core-postgres";
import { apiKeyContext, userContext } from "../../test-context";
import { createApiPostgresFixture } from "../__tests__/api-postgres";
import { approveHomePlanAssignmentsCore } from "./home-plan-approval";
import type { DelegationApprovalInput } from "./delegation-approval-load";
import { respondKernelDelegationRecommendationApprovalCore } from "./delegation-recommendation-approval";
import { respondApprovalRoute } from "./approval-response-route";
import { cancelRunRoute } from "./run-steering-routes";
import { delegationWorkOrderApprovalRequestId } from "./run-reads-streams";
import { tediApprovalsContractRouter } from "../tedi-approvals";

const effects = vi.hoisted(() => ({
	event: vi.fn(async () => ({})),
	promote: vi.fn(async () => "delegation-work"),
	foreignAttempt: vi.fn<
		() => Promise<{ id: string; startedAt: string } | null>
	>(async () => null),
	dispatch: vi.fn(async () => ({ childRunId: "child", status: "queued" })),
	workstation: vi.fn(),
	learning: vi.fn(),
	settle: vi.fn(),
	stop: vi.fn(async () => ({ attempted: true, outcome: "succeeded" as const })),
	policy: vi.fn<() => Promise<KernelGovernancePolicy | null>>(async () => null),
	fetch: vi.fn(() => {
		throw new Error("Unexpected external call");
	}),
}));
vi.mock("../kernel/kernel-event-writes", async (original) => ({
	...(await original<typeof import("../kernel/kernel-event-writes")>()),
	insertKernelRuntimeEvent: effects.event,
}));
vi.mock("../kernel/delegation-work-item", async (original) => ({
	...(await original<typeof import("../kernel/delegation-work-item")>()),
	createDelegationWorkItem: effects.promote,
	findForeignActiveAttempt: effects.foreignAttempt,
}));
vi.mock("./delegation-runners", async (original) => ({
	...(await original<typeof import("./delegation-runners")>()),
	kernelDelegateRunner: effects.dispatch,
	kernelChildStopper: effects.stop,
}));
vi.mock("./governance-policy", async (original) => ({
	...(await original<typeof import("./governance-policy")>()),
	readOrgGovernancePolicy: effects.policy,
}));
vi.mock("./run-reads-streams", async (original) => ({
	...(await original<typeof import("./run-reads-streams")>()),
	resolveKernelDelegateTarget: vi.fn(async () => ({
		id: "tedi-research",
		slug: "research",
	})),
	readKernelUserMessageContent: vi.fn(
		async () => "Review the fictional roadmap",
	),
}));
vi.mock("./workstation-dispatch", () => ({
	runWorkstationWorkOrderDispatch: effects.workstation,
}));
vi.mock(
	"../../../services/learning-interaction-recorder",
	async (original) => ({
		...(await original<
			typeof import("../../../services/learning-interaction-recorder")
		>()),
		recordObservedLearningInteraction: effects.learning,
	}),
);
vi.mock("../kernel/write-approval-settlement", async (original) => ({
	...(await original<typeof import("../kernel/write-approval-settlement")>()),
	settleHomeToolWriteApproval: effects.settle,
}));
vi.mock("../kernel/tedi-delegation-policy", async (original) => ({
	...(await original<typeof import("../kernel/tedi-delegation-policy")>()),
	readOrgDispatchPolicyLayer: vi.fn(async () => ({
		autonomy: { version: 1, maxRisk: "medium" },
	})),
}));

const ORG = "00000000-0000-4000-8000-000000000071";
const OTHER_ORG = "00000000-0000-4000-8000-000000000072";
const AT = "2026-01-01T00:00:00.000Z";
const FAR = "2099-01-01T00:00:00.000Z";
const requirement = {
	surface: "native",
	requiredCapabilities: [],
	fallbackSurface: null,
	prohibitedSurfaces: [],
	satisfiable: true,
	reason: "Review in isolation",
};
const delegationWorkOrder = {
	targetTediId: "tedi-research",
	sourceContent: "Review the fictional roadmap",
	executionRequirement: requirement,
};

function heldRun(
	id: string,
	conversationId: string,
	metadata: Record<string, unknown>,
) {
	return {
		id,
		organizationId: ORG,
		conversationId,
		status: "requires_approval" as const,
		createdAt: AT,
		updatedAt: AT,
		metadata,
	};
}

async function fixture(
	permissions = ["tedis:update", "os:approve"],
	role: "admin" | "member" = "admin",
) {
	const writes: string[] = [];
	const store = await seedStore((sql) => {
		if (/^\s*(insert|update|delete)\b/i.test(sql)) writes.push(sql);
	});
	const context = userContext({
		organizationId: ORG,
		sub: "operator",
		permissions,
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		db: store.db,
	});
	await store.pg.insert(kernelRuntimeRuns).values(
		heldRun("held-run", "home:test", {
			homeDelegation: {
				decision: { mode: "needs_approval" },
				workOrder: delegationWorkOrder,
			},
		}),
	);
	await store.pg.insert(organizationMembers).values({
		id: "member",
		organizationId: ORG,
		userId: "operator",
		email: "operator@example.test",
		role,
		status: "active",
	});
	writes.length = 0;
	const read = async () =>
		(await getKernelRuntimeRun(context.db, {
			id: "held-run",
			organizationId: ORG,
		}))!;
	const run = await read();
	const client = approvalClient(context);
	const respond = (input: Partial<DelegationApprovalInput>) =>
		respondKernelDelegationRecommendationApprovalCore(context, {
			organizationId: ORG,
			run,
			decision: "approve",
			...input,
		});
	return { store, context, writes, run, read, client, respond };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function seedStore(onQuery?: (sql: string) => void) {
	const store = await createApiPostgresFixture({ onQuery });
	await store.seed(organizations, [
		{ id: ORG, name: "Example", slug: "example" },
		{ id: OTHER_ORG, name: "Other", slug: "other" },
	]);
	await store.seed(tedis, [
		{
			id: "tedi-research",
			organizationId: ORG,
			name: "Research",
			slug: "research",
		},
	]);
	return store;
}

function approvalClient(context: FixtureContext) {
	return createRouterClient({ respond: respondApprovalRoute }, { context });
}
type FixtureContext = Parameters<
	typeof respondKernelDelegationRecommendationApprovalCore
>[0];

/** Each row's last writing transaction, so any committed change shows. */
async function rowVersions(f: Fixture) {
	const tables = [
		"kernel_runtime_runs",
		"kernel_runtime_events",
		"tedi_approval_requests",
		"work_items",
		"work_attempts",
		"audit_events",
	];
	const versions: Record<string, unknown[]> = {};
	for (const table of tables)
		versions[table] = (
			await f.store.engine.query(
				`SELECT xmin::text AS version FROM ${table} ORDER BY ctid`,
			)
		).rows;
	return versions;
}

function noEffects(writes?: string[]) {
	if (writes) expect(writes).toEqual([]);
	expect(effects.fetch).not.toHaveBeenCalled();
	for (const effect of [
		effects.event,
		effects.promote,
		effects.dispatch,
		effects.workstation,
		effects.learning,
		effects.settle,
		effects.stop,
	])
		expect(effect).not.toHaveBeenCalled();
}

function decisionReceipt(
	f: Fixture,
	at: string,
	payload: Record<string, unknown>,
) {
	const { id: runId, conversationId } = f.run;
	return {
		id: `home:${ORG}:event:delegation.approval.resolved:${conversationId}:${runId}:${at}`,
		organizationId: ORG,
		conversationId,
		runId,
		kind: "approval.resolved" as const,
		delegatedTediId: "tedi-research",
		createdAt: at,
		payload,
		runtimeMetadata: { source: "kernelRuntime.respondApproval" },
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("fetch", effects.fetch);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

describe("delegation approval core", () => {
	it("writes no approval event when Work admission refuses, and accepts a fresh decision", async () => {
		const f = await fixture();
		effects.promote.mockRejectedValueOnce(
			new ORPCError("CONFLICT", {
				message: "Work Item is not accepted",
				data: { rejectionCode: "not_accepted" },
			}),
		);
		await expect(f.respond({})).rejects.toThrow("Work Item is not accepted");
		expect(effects.event).not.toHaveBeenCalled();
		expect(await f.store.read(kernelRuntimeEvents)).toEqual([]);
		expect(effects.dispatch).not.toHaveBeenCalled();
		const saved = await f.read();
		expect(saved.status).toBe("requires_approval");
		expect(saved.metadata?.homeDelegationResolutionClaim).toBeUndefined();

		await f.respond({ run: saved });
		expect(effects.event).toHaveBeenCalledOnce();
		expect(effects.event.mock.invocationCallOrder[0]).toBeLessThan(
			effects.dispatch.mock.invocationCallOrder[0]!,
		);
	});
	it.each([
		{
			name: "a recorded continuation owns the run",
			metadata: (m: Record<string, unknown>) => ({
				...m,
				homeDelegationResume: {
					claimId: "fictional-claim",
					phase: "dispatching",
				},
			}),
		},
		{ name: "the run is completed", status: "completed" },
		{
			name: "the run has no pending delegation",
			metadata: () => ({}),
		},
	] as const)(
		"refuses a decision before every effect when $name",
		async (change) => {
			const f = await fixture();
			await expect(
				f.respond({
					run: {
						...f.run,
						...("status" in change ? { status: change.status } : {}),
						...("metadata" in change
							? { metadata: change.metadata(f.run.metadata ?? {}) }
							: {}),
					},
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			noEffects(f.writes);
		},
	);
	it("records an approval for Work another executor already holds without a second writer", async () => {
		const f = await fixture();
		effects.foreignAttempt.mockResolvedValueOnce({
			id: "lane-attempt",
			startedAt: "2026-11-03T16:53:00.000Z",
		});
		const result = await f.respond({ approvedWorkItemId: "work-held" });
		expect(result.run.status).toBe("canceled");
		expect(result.run.metadata?.homeDelegation).toMatchObject({
			resolutionStatus: "approved",
			inProgressAttemptId: "lane-attempt",
		});
		expect(effects.promote).not.toHaveBeenCalled();
		expect(effects.dispatch).not.toHaveBeenCalled();
	});
	it("reconciles a typed admission race and refuses one repeated parent resolution without dispatching", async () => {
		const f = await fixture();
		effects.foreignAttempt
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ id: "racing-attempt", startedAt: AT });
		effects.promote.mockRejectedValueOnce(
			new ORPCError("CONFLICT", { data: { rejectionCode: "already_running" } }),
		);
		const result = await f.respond({ approvedWorkItemId: "work-held" });
		expect(result.run.status).toBe("canceled");
		expect(result.run.metadata?.homeDelegation).toMatchObject({
			resolutionStatus: "approved",
			inProgressAttemptId: "racing-attempt",
		});
		await expect(
			f.respond({ approvedWorkItemId: "work-held", run: await f.read() }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(effects.promote).toHaveBeenCalledTimes(1);
		expect(effects.event).toHaveBeenCalledTimes(1);
		expect(effects.dispatch).not.toHaveBeenCalled();
		expect(effects.workstation).not.toHaveBeenCalled();
	});
	it.each([
		new Error("already_running"),
		new ORPCError("CONFLICT", { data: { rejectionCode: "approval_required" } }),
		new ORPCError("CONFLICT", { data: { rejectionCode: "already_running" } }),
	])(
		"does not suppress an admission failure without a matching race (%s)",
		async (error) => {
			const f = await fixture();
			effects.promote.mockRejectedValueOnce(error);
			await expect(f.respond({ approvedWorkItemId: "work-held" })).rejects.toBe(
				error,
			);
			expect((await f.read()).status).toBe("requires_approval");
			expect(effects.dispatch).not.toHaveBeenCalled();
		},
	);
	it("does not overwrite a competing Home transition while reconciling an admission race", async () => {
		const f = await fixture();
		effects.foreignAttempt
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ id: "racing-attempt", startedAt: AT });
		effects.promote.mockImplementationOnce(async () => {
			await f.store.engine.query(
				"UPDATE kernel_runtime_runs SET status = 'canceled', progress_label = 'Canceled by operator', updated_at = '2099-01-01T00:00:00.000Z' WHERE id = $1",
				[f.run.id],
			);
			throw new ORPCError("CONFLICT", {
				data: { rejectionCode: "already_running" },
			});
		});
		await expect(
			f.respond({ approvedWorkItemId: "work-held" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Home run changed"),
		});
		expect(await f.read()).toMatchObject({
			status: "canceled",
			progressLabel: "Canceled by operator",
		});
		expect(effects.dispatch).not.toHaveBeenCalled();
	});
	it("does not overwrite a Home transition that lands after the rejection latch", async () => {
		const f = await fixture();
		effects.event.mockImplementationOnce(async () => {
			await f.store.engine.query(
				"UPDATE kernel_runtime_runs SET progress_label = 'Moved by operator', updated_at = '2099-01-01T00:00:00.000Z' WHERE id = $1",
				[f.run.id],
			);
			return {};
		});
		await expect(f.respond({ decision: "reject" })).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Home run changed"),
		});
		expect(await f.read()).toMatchObject({
			status: "requires_approval",
			progressLabel: "Moved by operator",
		});
	});
	it("rejects without dispatch and prevents a stale approval from reversing the decision", async () => {
		const f = await fixture();
		await f.respond({ decision: "reject" });
		const rejected = await f.read();
		expect(rejected.status).toBe("canceled");
		expect(rejected.metadata?.homeDelegation).toMatchObject({
			resolutionStatus: "rejected",
		});
		expect(effects.promote).not.toHaveBeenCalled();
		expect(effects.dispatch).not.toHaveBeenCalled();
		const changes = await rowVersions(f);
		vi.clearAllMocks();
		await expect(f.respond({})).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("changed while"),
		});
		expect(await rowVersions(f)).toEqual(changes);
		noEffects();
	});
	it.each([
		{
			name: "an explicitly operator-held task",
			metadata: (m: Record<string, unknown>) => ({
				...m,
				homeDelegation: {
					...(m.homeDelegation as object),
					decision: {
						mode: "needs_approval",
						reason: "operator explicitly held dispatch for approval",
					},
				},
			}),
		},
		{
			name: "a critical workstation action",
			metadata: (m: Record<string, unknown>) => ({
				...m,
				approvalRequestId: "approval",
				delegationWorkOrder: {
					kind: "workstation.attach",
					sourceContent: "Email a customer",
					executionRequirement: requirement,
				},
			}),
		},
	])("does not let policy release $name", async ({ metadata }) => {
		const f = await fixture();
		await expect(
			f.respond({
				run: { ...f.run, metadata: metadata(f.run.metadata ?? {}) },
				resolvedBy: { type: "policy", id: "policy" },
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("Autonomy policy refused"),
		});
		noEffects(f.writes);
	});
});

describe("interrupted delegation resolution", () => {
	const CUT_OFF_AT = "2026-01-01T00:05:00.000Z";
	const operator = { type: "user", id: "operator" };
	/** The row a resolver leaves when it is cut off after taking its claim. */
	async function interrupted(
		f: Fixture,
		options: { claimedAt?: string; recorded?: "approved" | "rejected" } = {},
	) {
		const claimedAt = options.claimedAt ?? CUT_OFF_AT;
		const receipt = decisionReceipt(f, claimedAt, {
			status: options.recorded,
			delegationWorkOrder: { ...delegationWorkOrder, status: options.recorded },
			resolvedBy: operator,
			resolution: "Reviewed before the outage",
		});
		const metadata = {
			...f.run.metadata,
			homeDelegationResolutionClaim: {
				version: 1,
				phase: "resolving",
				claimId: "cut-off-claim",
				claimedAt,
				approvalEventId: receipt.id,
				approvalResolvedAt: claimedAt,
				organizationId: ORG,
				runId: "held-run",
				conversationId: "home:test",
				workItemId: null,
				scopeDigest: null,
			},
		};
		await f.store.pg
			.update(kernelRuntimeRuns)
			.set({ metadata, updatedAt: claimedAt })
			.where(eq(kernelRuntimeRuns.id, "held-run"));
		if (options.recorded)
			await f.store.pg.insert(kernelRuntimeEvents).values(receipt);
		f.writes.length = 0;
		return f.read();
	}

	it("refuses a decision while a live resolver still holds a fresh claim", async () => {
		const f = await fixture();
		const run = await interrupted(f, { claimedAt: new Date().toISOString() });
		await expect(f.respond({ run })).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Another approval resolution is still in progress",
		});
		noEffects(f.writes);
	});

	it("lets only one decision take over a stale claim that recorded nothing", async () => {
		const f = await fixture();
		const run = await interrupted(f);
		const result = await f.respond({ run, decision: "reject" });
		expect(result.run.status).toBe("canceled");
		await expect(f.respond({ run })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(effects.event).toHaveBeenCalledOnce();
		expect(effects.dispatch).not.toHaveBeenCalled();
	});

	it.each([
		["approved", "reject", "approve", "queued", 1],
		["rejected", "approve", "reject", "canceled", 0],
	] as const)(
		"can finish a recorded %s but cannot reverse it",
		async (recorded, opposite, decision, status, dispatches) => {
			const f = await fixture();
			const run = await interrupted(f, { recorded });
			await expect(
				f.respond({ run, decision: opposite }),
			).rejects.toMatchObject({
				code: "CONFLICT",
			});
			noEffects(f.writes);
			const result = await f.respond({ run, decision });
			expect(result.run.status).toBe(status);
			expect(result.run.metadata?.homeDelegation).toMatchObject({
				resolutionStatus: recorded,
				resolvedAt: CUT_OFF_AT,
				resolvedBy: operator,
			});
			expect(effects.event).not.toHaveBeenCalled();
			expect(effects.dispatch).toHaveBeenCalledTimes(dispatches);
		},
	);

	it("does not take over when a receipt appears after the claim was read", async () => {
		const f = await fixture();
		const run = await interrupted(f);
		// The cut-off resolver's receipt lands between the read and the takeover.
		const lookup = vi
			.spyOn(
				await import("@tedix/db/queries/kernel-runtime-events/single-run-reads"),
				"getKernelRuntimeEventById",
			)
			.mockImplementationOnce(async () => {
				await f.store.pg
					.insert(kernelRuntimeEvents)
					.values(decisionReceipt(f, CUT_OFF_AT, { status: "approved" }));
				return undefined;
			});
		await expect(f.respond({ run, decision: "reject" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		lookup.mockRestore();
		expect(effects.event).not.toHaveBeenCalled();
		expect((await f.read()).status).toBe("requires_approval");
	});
});

describe("operator delegation approval route", () => {
	it("refuses a different requested organization", async () => {
		const f = await fixture();
		await expect(
			f.client.respond({
				runId: f.run.id,
				organizationId: OTHER_ORG,
				decision: "approve",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		noEffects(f.writes);
	});
	it("does not find a run owned by another organization", async () => {
		const f = await fixture();
		const context = { ...f.context, organizationId: OTHER_ORG };
		await expect(
			approvalClient(context).respond({ runId: f.run.id, decision: "reject" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		noEffects(f.writes);
	});
	it.each(["role = 'member'", "role = 'owner', status = 'deactivated'"])(
		"refuses delegation approval despite permission when %s",
		async (membership) => {
			const f = await fixture();
			await f.store.engine.exec(
				`UPDATE organization_members SET ${membership}`,
			);
			await expect(
				f.client.respond({ runId: f.run.id, decision: "approve" }),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("owner or admin"),
			});
			noEffects(f.writes);
		},
	);
	it("approves once and keeps the invocation alive through dispatch", async () => {
		// A browser leaving the page cancels the request; without this the
		// invocation died between admitting the Attempt and delivering the
		// work order, leaving the card pending behind an orphaned Attempt.
		const f = await fixture();
		const kept: Promise<unknown>[] = [];
		f.context.waitUntil = (promise) => {
			kept.push(promise);
		};
		const result = await f.client.respond({
			runId: f.run.id,
			decision: "approve",
		});
		expect(result.run.status).toBe("queued");
		const saved = await f.read();
		expect(saved.metadata?.homeDelegation).toMatchObject({
			resolutionStatus: "approved",
		});
		expect(kept).toHaveLength(1);
		await Promise.all(kept);
		await expect(f.respond({ run: saved })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(effects.dispatch).toHaveBeenCalledTimes(1);
		expect(effects.promote).toHaveBeenCalledTimes(1);
	});
});

describe("Home plan Work promotion", () => {
	async function planFixture(withProposedSibling = false) {
		const f = await fixture();
		const plan = {
			id: "plan",
			summary: "Review a fictional roadmap",
			status: "proposed",
			createdAt: AT,
			dependencies: [],
			assignments: [
				{
					id: "assignment",
					ownerTediId: "tedi-research",
					ownerLabel: "Research",
					routeKind: "agent",
					objective: "Review roadmap",
					confidence: 1,
					required: true,
					status: "proposed",
					expectedEvidence: ["Summary"],
				},
			],
		};
		if (withProposedSibling) {
			plan.assignments.push({ ...plan.assignments[0]!, id: "sibling" });
		}
		await f.store.engine.query("UPDATE kernel_runtime_runs SET metadata = $1", [
			JSON.stringify({ homePlan: plan }),
		]);
		const approve = () =>
			approveHomePlanAssignmentsCore(f.context, {
				organizationId: ORG,
				homeRunId: f.run.id,
				assignmentIds: ["assignment"],
				dispatch: false,
			});
		const reject = (assignmentId: string) =>
			f.client.respond({
				runId: f.run.id,
				decision: "reject",
				assignmentIds: [assignmentId],
			});
		return { ...f, approve, reject };
	}
	it("promotes once without a known project and reuses the Work for a repeated selection", async () => {
		const f = await planFixture();
		const first = await f.approve();
		const second = await f.approve();
		expect(first.assignments[0]).toMatchObject({
			status: "approved",
			childRunId: null,
		});
		expect(second.assignments[0]?.workItemId).toBe(
			first.assignments[0]?.workItemId,
		);
		expect(
			(
				await f.store.engine.query(
					`SELECT id, disposition, project_id, metadata->'needsProject' AS "needsProject" FROM work_items`,
				)
			).rows,
		).toEqual([
			{
				id: first.assignments[0]?.workItemId,
				disposition: "accepted",
				project_id: expect.any(String),
				needsProject: true,
			},
		]);
		expect(effects.dispatch).not.toHaveBeenCalled();
	});
	it("keeps the plan and run open until the last proposed assignment is rejected", async () => {
		const f = await planFixture(true);
		const first = await f.reject("assignment");
		expect(first.homePlan).toMatchObject({
			status: "proposed",
			assignments: [
				{ id: "assignment", status: "canceled" },
				{ id: "sibling", status: "proposed" },
			],
		});
		expect(await f.read()).toMatchObject({
			status: f.run.status,
			completedAt: null,
		});

		const last = await f.reject("sibling");
		expect(last.homePlan?.status).toBe("canceled");
		expect(await f.read()).toMatchObject({
			status: "canceled",
			completedAt: expect.any(String),
		});
	});
	it.each([true, false])(
		"rejects an approved assignment ID without writing (proposed sibling: %s)",
		async (withProposedSibling) => {
			const f = await planFixture(withProposedSibling);
			await f.approve();
			f.writes.length = 0;
			vi.clearAllMocks();
			await expect(f.reject("assignment")).rejects.toMatchObject({
				code: "CONFLICT",
			});
			noEffects(f.writes);
		},
	);
	it("enforces the fan-out cap before promoting even one assignment", async () => {
		const f = await planFixture();
		effects.policy.mockResolvedValueOnce({ maxDelegationsPerTurn: 1 });
		await expect(
			approveHomePlanAssignmentsCore(f.context, {
				organizationId: ORG,
				homeRunId: f.run.id,
				dispatch: true,
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("fan-out cap"),
		});
		noEffects(f.writes);
	});
});

function approvalRow(id: string): typeof tediApprovalRequests.$inferInsert {
	return {
		id,
		tediId: "tedi-research",
		orgId: ORG,
		status: "pending",
		createdAt: AT,
		expiresAt: FAR,
		actionType: "home.tool_write",
		description: "Fictional document update",
	};
}

function workstationApproval(
	id: string,
	homeRunId: string,
	conversationId: string,
) {
	return {
		...approvalRow(id),
		actionType: "workstation.attach",
		description: "Attach the certified workstation",
		payload: {
			source: "home.workstation_attach",
			homeRunId,
			homeConversationId: conversationId,
			delegateToTediId: "tedi-research",
			workOrder: { kind: "workstation.attach", targetTediId: "tedi-research" },
		},
	};
}

async function parkApproval(
	f: Fixture,
	row: typeof tediApprovalRequests.$inferInsert,
) {
	await f.store.pg.insert(tediApprovalRequests).values(row);
	await f.store.engine.query(
		"UPDATE kernel_runtime_runs SET metadata = $1 WHERE id = $2",
		[JSON.stringify({ approvalRequestId: row.id }), f.run.id],
	);
	f.writes.length = 0;
}

function pendingWrite(
	f: Fixture,
	row: Partial<typeof tediApprovalRequests.$inferInsert> = {},
	payload: Record<string, unknown> = {},
) {
	return parkApproval(f, {
		...approvalRow("write-approval"),
		payload: {
			kind: "home_tool_write",
			appSlug: "example",
			toolName: "update_document",
			organizationId: row.orgId ?? ORG,
			homeRunId: f.run.id,
			conversationId: f.run.conversationId,
			args: { title: "Example" },
			...payload,
		},
		...row,
	});
}
const approvalStatus = async (f: Fixture) =>
	(await f.store.engine.query("SELECT status FROM tedi_approval_requests"))
		.rows[0];

describe("write approval guards reached through respondApproval", () => {
	it("denies an operational member without approval permission", async () => {
		const f = await fixture(["tedis:update"], "member");
		await pendingWrite(f);
		await expect(
			f.client.respond({ runId: f.run.id, decision: "reject" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		noEffects(f.writes);
	});

	it("does not accept a machine's tedi-write scope as approval authority", async () => {
		const f = await fixture();
		await pendingWrite(f);
		const context = apiKeyContext({
			organizationId: ORG,
			scopes: ["tedis:write", "mcp:tedis.write"],
			env: f.context.env,
		});
		await expect(
			approvalClient(context).respond({ runId: f.run.id, decision: "approve" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		noEffects(f.writes);
	});

	it("retains explicit approval authority", async () => {
		const f = await fixture(["os:approve"], "member");
		await pendingWrite(f);
		await f.client.respond({ runId: f.run.id, decision: "approve" });
		expect(await approvalStatus(f)).toEqual({ status: "approved" });
		expect(effects.settle).toHaveBeenCalledOnce();
	});

	it("refuses another organization's approval before the latch", async () => {
		const f = await fixture();
		await pendingWrite(f, { orgId: OTHER_ORG });
		await expect(
			f.client.respond({ runId: f.run.id, decision: "approve" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		noEffects(f.writes);
	});
});

describe.each(["write", "workstation attach", "durable Code Mode"] as const)(
	"%s approval conflicts through respondApproval",
	(target) => {
		async function park(
			row: Partial<typeof tediApprovalRequests.$inferInsert> = {},
		) {
			const f = await fixture();
			const runtime = vi.fn(async () => Response.json({ ok: true }));
			const { id: homeRunId, conversationId } = f.run;
			if (target === "write") {
				await pendingWrite(f, row);
			} else if (target === "workstation attach") {
				await parkApproval(f, {
					...workstationApproval("attach-approval", homeRunId, conversationId),
					...row,
				});
			} else {
				await f.store.engine.exec(
					"UPDATE kernel_runtime_runs SET child_run_id = 'child'",
				);
				f.context.env.SECRETS_MASTER_KEY = "test-key";
				f.context.env.TEDI_SERVICE = { fetch: runtime } as Fetcher;
				await parkApproval(f, {
					...approvalRow("durable-approval"),
					actionType: "codemode_execute_write",
					payload: {
						kind: "codemode_execute_write",
						executionMode: "durable_call",
						organizationId: ORG,
						tediId: "tedi-research",
						conversationId,
						sessionKey: "session",
						executionId: "execution",
						codeHash: "hash",
						riskTier: "high",
						homeRunId,
						childRunId: "child",
						pendingSeq: 1,
						connector: "example",
						method: "update",
					},
					...row,
				});
			}
			const approve = () =>
				f.client.respond({ runId: homeRunId, decision: "approve" });
			return { ...f, runtime, approve };
		}

		it("refuses an expired approval before writing or calling the runtime", async () => {
			const f = await park({ expiresAt: AT });
			await expect(f.approve()).rejects.toMatchObject({ code: "CONFLICT" });
			noEffects(f.writes);
			expect(f.runtime).not.toHaveBeenCalled();
		});

		if (target === "durable Code Mode") {
			it("cannot replay a decision at the runtime once the approval is closed", async () => {
				const f = await park({ status: "approved" });
				await expect(f.approve()).rejects.toMatchObject({ code: "CONFLICT" });
				noEffects(f.writes);
				expect(f.runtime).not.toHaveBeenCalled();
			});
		}

		it("preserves the winning decision when the conditional update loses", async () => {
			const f = await park();
			// Simulate the other decision winning after the handler reads pending.
			await f.store.engine.exec(`
				CREATE FUNCTION concurrent_approval() RETURNS trigger AS $$
				BEGIN
					UPDATE tedi_approval_requests SET status = 'rejected' WHERE id = OLD.id;
					RETURN NULL;
				END;
				$$ LANGUAGE plpgsql;
				CREATE TRIGGER concurrent_approval BEFORE UPDATE OF status ON tedi_approval_requests
				FOR EACH ROW
				WHEN (OLD.status = 'pending' AND NEW.status = 'approved')
				EXECUTE FUNCTION concurrent_approval();
			`);
			await expect(f.approve()).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringContaining("Failed to resolve request"),
			});
			expect(await approvalStatus(f)).toEqual({ status: "rejected" });
			if (target === "durable Code Mode")
				expect(f.runtime).toHaveBeenCalledOnce();
			expect(effects.settle).not.toHaveBeenCalled();
			expect(effects.workstation).not.toHaveBeenCalled();
			expect(effects.learning).not.toHaveBeenCalled();
		});
	},
);

describe("Home approve with changes", () => {
	const editable = (f: Fixture) =>
		pendingWrite(
			f,
			{},
			{
				initiatedByUserId: "requester",
				args: { title: "Draft", accountId: "original" },
				editableFields: [
					{
						name: "title",
						label: "Title",
						required: true,
						schema: { type: "string", maxLength: 20 },
					},
				],
			},
		);

	it("stores and audits edits, preserves requester identity, and settles only once", async () => {
		const f = await fixture();
		await editable(f);
		await f.client.respond({
			runId: f.run.id,
			decision: "approve",
			edits: { title: "Final" },
		});
		const [row] = await f.store.read(tediApprovalRequests);
		expect(row!.status).toBe("approved");
		const stored = row!.payload as {
			approverEdits: { changes: unknown };
		};
		expect(stored).toMatchObject({
			args: { title: "Final", accountId: "original" },
			initiatedByUserId: "requester",
			approverEdits: {
				editedBy: "operator",
				changes: [{ field: "title", before: "Draft", after: "Final" }],
			},
		});
		expect(effects.settle).toHaveBeenCalledWith(
			f.context,
			expect.objectContaining({
				approval: expect.objectContaining({ payload: stored }),
			}),
		);
		const [audit] = await f.store.read(auditEvents, {
			where: eq(auditEvents.resourceId, "write-approval"),
		});
		expect(audit!.metadata).toMatchObject({
			approverEdits: stored.approverEdits.changes,
		});
		await expect(
			f.client.respond({
				runId: f.run.id,
				decision: "approve",
				edits: { title: "Again" },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(effects.settle).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ decision: "reject" as const, edits: { title: "Final" } },
		{
			decision: "approve" as const,
			delegateRecommendation: true,
			edits: { title: "Final" },
		},
		{ decision: "approve" as const, edits: { accountId: "redirected" } },
	])("refuses invalid Home edits before resolution: %j", async (input) => {
		const f = await fixture();
		await editable(f);
		await expect(
			f.client.respond({ runId: f.run.id, ...input }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		noEffects(f.writes);
	});

	it("does not silently ignore edits on a delegation", async () => {
		const f = await fixture();
		await expect(
			f.client.respond({
				runId: f.run.id,
				decision: "approve",
				edits: { title: "Final" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		noEffects(f.writes);
	});
});

async function resumedNativeFixture(
	surface: "native" | "workstation" = "native",
) {
	const f = await fixture();
	const childRunId =
		surface === "workstation"
			? workstationDispatchIdentity({
					homeRunId: f.run.id,
					target: { id: "tedi-research" },
				}).runtimeRunId
			: predictAgentRunId({
					clientRequestId: `${f.run.id}:approved:tedi-research`,
					tediId: "tedi-research",
				});
	const workOrder = {
		...delegationWorkOrder,
		status: "approved",
		executionRequirement: { ...requirement, surface },
	};
	const receipt = decisionReceipt(f, AT, {
		status: "approved",
		delegationWorkOrder: workOrder,
		resolvedBy: null,
	});
	const eventId = receipt.id;
	await f.store.pg.insert(workItems).values({
		id: "delegation-work",
		orgId: ORG,
		title: "Fictional bounded review",
		disposition: "accepted",
		version: 2,
		admissionSpecRevision: "fictional-spec",
		createdAt: AT,
		updatedAt: AT,
	});
	await f.store.pg.insert(kernelRuntimeEvents).values({
		...receipt,
		runtimeMetadata: {
			...receipt.runtimeMetadata,
			dispatch: "home-delegation-approved",
		},
	});
	const marker = {
		version: 1,
		claimId: "fictional-claim",
		approvalEventId: eventId,
		approvalResolvedAt: AT,
		workItemId: "delegation-work",
		workItemVersion: 2,
		admissionSpecRevision: "fictional-spec",
		scopeDigest: "d".repeat(64),
		claimedAt: AT,
		phase: "claimed",
		targetTediId: "tedi-research",
		expectedChildRunId: childRunId,
	};
	await f.store.pg
		.update(kernelRuntimeRuns)
		.set({ metadata: { ...f.run.metadata, homeDelegationResume: marker } })
		.where(eq(kernelRuntimeRuns.id, f.run.id));
	const run = await f.read();
	const pending: Promise<unknown>[] = [];
	f.context.waitUntil = (promise) => {
		pending.push(promise);
	};
	const invoke = () =>
		f.respond({
			run,
			approvedWorkItemId: "delegation-work",
			recordedApproval: {
				claimId: marker.claimId,
				eventId,
				resolvedAt: AT,
				workOrder,
				resolvedBy: null,
				resolution: null,
			},
		});
	const childSubmission = () =>
		f.store.pg.insert(runtimeSubmissions).values({
			id: `sub:${childRunId}`,
			organizationId: ORG,
			subjectKind: "tedi",
			subjectId: "tedi-research",
			runId: childRunId,
			sourceKind: "tedi_message",
			phase: "admitted",
			status: "running",
		});
	const cancel = () =>
		f.store.pg
			.update(kernelRuntimeRuns)
			.set({ status: "canceled" })
			.where(eq(kernelRuntimeRuns.id, f.run.id));
	return { ...f, childRunId, pending, invoke, childSubmission, cancel };
}

function holdDispatch(childRunId: string) {
	const ack = Promise.withResolvers<{ childRunId: string; status: string }>();
	effects.dispatch.mockReturnValueOnce(ack.promise);
	return {
		async timeOut() {
			await vi.waitFor(() => expect(effects.dispatch).toHaveBeenCalledOnce());
			await vi.advanceTimersByTimeAsync(20_001);
		},
		acknowledge: () => ack.resolve({ childRunId, status: "queued" }),
	};
}
const stoppedChild = (childRunId: string) =>
	expect(effects.stop).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ childRunId, delegatedTediId: "tedi-research" }),
	);

describe("native recorded approval single-send lifecycle", () => {
	it.each([
		{ waitUntil: false, outcome: "succeeded" },
		{ waitUntil: true, outcome: "unknown" },
	])(
		"records one $outcome stop after a workstation acknowledgement and cancellation (waitUntil=$waitUntil)",
		async ({ waitUntil, outcome }) => {
			const f = await resumedNativeFixture("workstation");
			if (!waitUntil) delete f.context.waitUntil;
			const adapter = await vi.importActual<
				typeof import("./workstation-dispatch")
			>("./workstation-dispatch");
			effects.workstation.mockImplementationOnce(
				adapter.runWorkstationWorkOrderDispatch,
			);
			effects.dispatch.mockImplementationOnce(async () => {
				await f.childSubmission();
				await f.cancel();
				return { childRunId: f.childRunId, status: "queued" };
			});
			if (outcome === "unknown")
				effects.stop.mockRejectedValueOnce(new Error("Child stop unavailable"));
			await f.invoke();
			await Promise.all(f.pending);
			stoppedChild(f.childRunId);
			const saved = await f.read();
			expect(saved.status).toBe("canceled");
			expect(saved.metadata?.homeDelegationResume).toMatchObject({
				observation: {
					outcome: "acknowledged",
					observedChildRunId: f.childRunId,
				},
				stopObservation: { outcome: "attempted", completion: { outcome } },
			});
		},
	);

	it("uses the original decision once and refuses a duplicate internal send", async () => {
		const f = await resumedNativeFixture();
		effects.dispatch.mockResolvedValueOnce({
			childRunId: f.childRunId,
			status: "queued",
		});
		const result = await f.invoke();
		expect(result.run.childRunId).toBe(f.childRunId);
		expect(effects.event).not.toHaveBeenCalled();
		expect(effects.stop).not.toHaveBeenCalled();
		await expect(f.invoke()).rejects.toThrow(/already started/);
		expect(effects.dispatch).toHaveBeenCalledTimes(1);
	});
	it("honors cancellation before the provider boundary", async () => {
		const f = await resumedNativeFixture();
		effects.promote.mockImplementationOnce(async () => {
			await f.cancel();
			return "delegation-work";
		});
		await expect(f.invoke()).rejects.toThrow(/canceled or already started/);
		expect(effects.dispatch).not.toHaveBeenCalled();
		expect((await f.read()).status).toBe("canceled");
	});
	it.each([false, true])(
		"retains actual late ACK after timeout without another send (canceled=%s)",
		async (canceled) => {
			vi.useFakeTimers();
			try {
				const f = await resumedNativeFixture();
				const dispatch = holdDispatch(f.childRunId);
				const invocation = f.invoke();
				await dispatch.timeOut();
				const first = await invocation;
				expect(first.run.metadata?.homeDelegationResume).toMatchObject({
					observation: { outcome: "unknown", observedChildRunId: null },
				});
				if (canceled) await f.cancel();
				await f.childSubmission();
				dispatch.acknowledge();
				await Promise.all(f.pending);
				const saved = await f.read();
				expect(saved.metadata?.homeDelegationResume).toMatchObject({
					observation: { outcome: "unknown" },
					lateObservation: {
						outcome: "acknowledged",
						observedChildRunId: f.childRunId,
					},
				});
				expect(saved.status).toBe(canceled ? "canceled" : "queued");
				expect(effects.dispatch).toHaveBeenCalledTimes(1);
				expect(effects.event).not.toHaveBeenCalled();
				if (canceled) stoppedChild(f.childRunId);
				else expect(effects.stop).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		},
	);
	it("retains a real late ACK even when recording the initial timeout fails", async () => {
		vi.useFakeTimers();
		const writer = vi.spyOn(
			runQueries,
			"recordApprovedHomeDelegationResumeDispatch",
		);
		try {
			const f = await resumedNativeFixture();
			const dispatch = holdDispatch(f.childRunId);
			writer.mockRejectedValueOnce(
				new Error("fictional evidence database unavailable"),
			);
			const invocation = f.invoke();
			const rejected = expect(invocation).rejects.toThrow(
				"fictional evidence database unavailable",
			);
			await dispatch.timeOut();
			await rejected;
			dispatch.acknowledge();
			await Promise.all(f.pending);
			expect((await f.read()).metadata?.homeDelegationResume).toMatchObject({
				observation: {
					outcome: "acknowledged",
					observedChildRunId: f.childRunId,
				},
			});
			expect(effects.dispatch).toHaveBeenCalledTimes(1);
		} finally {
			writer.mockRestore();
			vi.useRealTimers();
		}
	});
});

describe("workstation attach approvals of a canceled Home run", () => {
	it("closes only the canceled run's approval and keeps the replacement actionable on both surfaces", async () => {
		const store = await seedStore();
		const context = apiKeyContext({
			organizationId: ORG,
			scopes: ["*"],
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			db: store.db,
		});
		effects.workstation.mockResolvedValueOnce({});
		// Home caller idempotency keys are not UUIDs; approval ids are UUID digests.
		const staleRunId = "home-attach-canceled";
		const validRunId = "home-attach-replacement";
		const staleId = await delegationWorkOrderApprovalRequestId(staleRunId);
		const validId = await delegationWorkOrderApprovalRequestId(validRunId);
		const conversationId = "home:attach";
		await store.pg
			.insert(tediApprovalRequests)
			.values([
				workstationApproval(staleId, staleRunId, conversationId),
				workstationApproval(validId, validRunId, conversationId),
			]);
		await store.pg.insert(kernelRuntimeRuns).values([
			heldRun(staleRunId, conversationId, { approvalRequestId: staleId }),
			heldRun(validRunId, conversationId, {
				approvalRequestId: validId,
				workItemId: "wi-attach",
			}),
		]);
		const kernel = createRouterClient(
			{ respondApproval: respondApprovalRoute, cancelRun: cancelRunRoute },
			{ context },
		);
		const approvals = createRouterClient(tediApprovalsContractRouter, {
			context,
		});
		const status = async (id: string) =>
			(
				await store.engine.query(
					"SELECT status FROM tedi_approval_requests WHERE id = $1",
					[id],
				)
			).rows[0];

		const canceled = await kernel.cancelRun({
			runId: staleRunId,
			reason: "replaced by a new work order",
		});
		expect(canceled.run.status).toBe("canceled");
		expect(await status(staleId)).toEqual({ status: "cancelled" });

		// The stale row survives as a cancelled audit record with its provenance.
		const [audit] = await store.read(auditDeliveryOutbox, {
			where: and(
				eq(auditDeliveryOutbox.resourceId, staleId),
				eq(auditDeliveryOutbox.action, "approval.cancelled"),
			),
		});
		expect(audit!.metadata).toMatchObject({
			homeRunId: staleRunId,
			reason: "parent_run_canceled",
		});

		// Nothing can action the stale card on either surface.
		await expect(
			kernel.respondApproval({ runId: staleRunId, decision: "approve" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			approvals.resolve({ id: staleId, status: "approved" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(effects.workstation).not.toHaveBeenCalled();

		// The replacement keeps its approval: the typed surface opens it through
		// the hashed id, and Home approves and dispatches it on the live Attempt.
		await store.pg.insert(workItems).values({
			id: "wi-attach",
			orgId: ORG,
			title: "Attach the certified workstation",
			disposition: "accepted",
			admissionSpecRevision: "fictional-spec",
			createdAt: AT,
			updatedAt: AT,
		});
		// Seeds write a running Attempt directly; admission is not under test here.
		const attemptRunId = workstationDispatchIdentity({
			homeRunId: validRunId,
			target: { id: "tedi-research" },
		}).runtimeRunId;
		await seedUnchecked(
			store.engine,
			`INSERT INTO work_attempts (id, admission_id, work_item_id, org_id, executor_type, executor_id, run_id, runtime_state, attempt_number, started_at, heartbeat_at, expires_at)
			VALUES ('attempt-attach', 'admission-attach', 'wi-attach', '${ORG}', 'tedi', 'tedi-research', '${attemptRunId}', 'running', 1, '${AT}', '${AT}', '${FAR}')`,
		);
		expect(await approvals.getById({ id: validId })).toMatchObject({
			status: "pending",
		});
		const approved = await kernel.respondApproval({
			runId: validRunId,
			decision: "approve",
		});
		expect(approved.run.status).toBe("queued");
		expect(effects.workstation).toHaveBeenCalledTimes(1);
		expect(await status(validId)).toEqual({ status: "approved" });
	});
});
