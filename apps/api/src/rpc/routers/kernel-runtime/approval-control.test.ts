import type { KernelGovernancePolicy } from "@tedix/api-contract/utils/kernel-write-approval";
import { createRouterClient, ORPCError } from "@orpc/server";
import { tediApprovalRequests } from "@tedix/db/schema/approvals";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import { kernelRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { eq } from "drizzle-orm";
import * as runQueries from "@tedix/db/queries/kernel-home-delegation-resume-dispatch";
import { workstationDispatchIdentity } from "../kernel/workstation-dispatch";
import { predictAgentRunId } from "../kernel/runtime-shared";
import { workItems, workAttempts } from "@tedix/db/schema/work-items";
import { runtimeSubmissions } from "@tedix/db/schema/runtime-submissions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { apiKeyContext, userContext } from "../../test-context";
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

async function fixture(
	permissions = ["tedis:update", "os:approve"],
	role: "admin" | "member" = "admin",
) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const writes: string[] = [];
	const DB = createD1Facade(sqlite, {
		onPrepare: (sql) => {
			if (/^\s*(insert|update|delete|replace)\b/i.test(sql)) writes.push(sql);
		},
	});
	const context = userContext({
		organizationId: ORG,
		sub: "operator",
		permissions,
		env: { ENVIRONMENT: "test", DB } as CloudflareEnv,
	});
	await context.db.insert(kernelRuntimeRuns).values({
		id: "held-run",
		organizationId: ORG,
		conversationId: "home:test",
		status: "requires_approval",
		createdAt: AT,
		updatedAt: AT,
		metadata: {
			homeDelegation: {
				decision: { mode: "needs_approval" },
				workOrder: {
					targetTediId: "tedi-research",
					sourceContent: "Review the fictional roadmap",
					executionRequirement: requirement,
				},
			},
		},
	});
	await context.db.insert(organizationMembers).values({
		id: "member",
		organizationId: ORG,
		descopeUserId: "operator",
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
	const client = createRouterClient(
		{ respond: respondApprovalRoute },
		{ context },
	);
	const respond = (input: Partial<DelegationApprovalInput>) =>
		respondKernelDelegationRecommendationApprovalCore(context, {
			organizationId: ORG,
			run,
			decision: "approve",
			...input,
		});
	return { sqlite, context, writes, run, read, client, respond };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function noEffects(writes: string[]) {
	expect(writes).toEqual([]);
	expect(effects.fetch).not.toHaveBeenCalled();
	for (const effect of [
		effects.event,
		effects.promote,
		effects.dispatch,
		effects.workstation,
		effects.learning,
		effects.settle,
	])
		expect(effect).not.toHaveBeenCalled();
}
beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("fetch", effects.fetch);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

describe("delegation approval core", () => {
	it("retains the recorded operator decision when downstream Work admission fails", async () => {
		const f = await fixture();
		effects.event.mockImplementationOnce(async (...args: unknown[]) => {
			const input = args[1] as typeof kernelRuntimeEvents.$inferInsert;
			await f.context.db.insert(kernelRuntimeEvents).values(input);
			return input;
		});
		effects.promote.mockRejectedValueOnce(
			new ORPCError("CONFLICT", {
				message: "current Work risk approval is missing",
			}),
		);
		await expect(f.respond({})).rejects.toThrow("risk approval is missing");
		expect(effects.event).toHaveBeenCalledExactlyOnceWith(
			f.context,
			expect.objectContaining({
				kind: "approval.resolved",
				payload: expect.objectContaining({ status: "approved" }),
			}),
		);
		expect(effects.dispatch).not.toHaveBeenCalled();
		const saved = await f.read();
		expect(saved.status).toBe("requires_approval");
		expect(saved.metadata?.homeDelegationResolutionClaim).toMatchObject({
			phase: "admission_failed",
		});
	});
	it.each(["approve", "reject"] as const)(
		"records an authorized %s and dispatches only an approval",
		async (decision) => {
			const f = await fixture();
			const result = await f.respond({ decision, note: "Reviewed" });
			expect(result.run.status).toBe(
				decision === "approve" ? "queued" : "canceled",
			);
			expect(result.run.metadata?.homeDelegation).toMatchObject({
				resolutionStatus: decision === "approve" ? "approved" : "rejected",
			});
			expect(effects.dispatch).toHaveBeenCalledTimes(
				decision === "approve" ? 1 : 0,
			);
			expect(effects.promote).toHaveBeenCalledTimes(
				decision === "approve" ? 1 : 0,
			);
			expect(effects.workstation).not.toHaveBeenCalled();
		},
	);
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
		{ name: "the run is canceled", status: "canceled" },
		{
			name: "the delegation is already approved",
			metadata: (m: Record<string, unknown>) => ({
				...m,
				homeDelegation: {
					...(m.homeDelegation as object),
					resolutionStatus: "approved",
				},
			}),
		},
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
	it.each(["untyped", "different-rejection", "no-current-holder"])(
		"does not suppress an admission failure with %s",
		async (kind) => {
			const f = await fixture();
			const error =
				kind === "untyped"
					? new Error("already_running")
					: new ORPCError("CONFLICT", {
							data: {
								rejectionCode:
									kind === "different-rejection"
										? "approval_required"
										: "already_running",
							},
						});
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
			f.sqlite
				.prepare(
					"UPDATE kernel_runtime_runs SET status = 'canceled', progress_label = 'Canceled by operator', updated_at = '2099-01-01T00:00:00.000Z' WHERE id = ?",
				)
				.run(f.run.id);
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
	it("loses a stale compare-and-set without promoting or dispatching twice", async () => {
		const f = await fixture();
		await f.respond({ decision: "reject" });
		const changes = f.sqlite.prepare("SELECT total_changes() AS n").get();
		vi.clearAllMocks();
		await expect(f.respond({})).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("changed while"),
		});
		expect(f.sqlite.prepare("SELECT total_changes() AS n").get()).toEqual(
			changes,
		);
		for (const effect of [effects.event, effects.promote, effects.dispatch])
			expect(effect).not.toHaveBeenCalled();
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
	const recordedEventId = `home:${ORG}:event:delegation.approval.resolved:home:test:held-run:${CUT_OFF_AT}`;
	/** The row a resolver leaves when it is cut off after taking its claim. */
	async function interrupted(
		f: Fixture,
		options: { claimedAt?: string; recorded?: "approved" | "rejected" } = {},
	) {
		const claimedAt = options.claimedAt ?? CUT_OFF_AT;
		const metadata = {
			...f.run.metadata,
			homeDelegationResolutionClaim: {
				version: 1,
				phase: "resolving",
				claimId: "cut-off-claim",
				claimedAt,
				approvalEventId: recordedEventId,
				approvalResolvedAt: claimedAt,
				organizationId: ORG,
				runId: "held-run",
				conversationId: "home:test",
				workItemId: null,
				scopeDigest: null,
			},
		};
		await f.context.db
			.update(kernelRuntimeRuns)
			.set({ metadata, updatedAt: claimedAt })
			.where(eq(kernelRuntimeRuns.id, "held-run"));
		if (options.recorded) {
			const workOrder = (
				f.run.metadata?.homeDelegation as Record<string, unknown>
			).workOrder as Record<string, unknown>;
			await f.context.db.insert(kernelRuntimeEvents).values({
				id: recordedEventId,
				organizationId: ORG,
				conversationId: "home:test",
				runId: "held-run",
				kind: "approval.resolved",
				delegatedTediId: "tedi-research",
				createdAt: claimedAt,
				payload: {
					status: options.recorded,
					delegationWorkOrder: { ...workOrder, status: options.recorded },
					resolvedBy: { type: "user", id: "operator" },
					resolution: "Reviewed before the outage",
				},
				runtimeMetadata: { source: "kernelRuntime.respondApproval" },
			});
		}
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
		expect(effects.event).toHaveBeenCalledOnce();
		expect(
			(await f.read()).metadata?.homeDelegationResolutionClaim,
		).toMatchObject({ phase: "resolving", takeoverOf: "cut-off-claim" });
		vi.clearAllMocks();
		await expect(f.respond({ run })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		for (const effect of [effects.event, effects.promote, effects.dispatch])
			expect(effect).not.toHaveBeenCalled();
	});

	it("finishes a recorded approval with its one receipt instead of deciding again", async () => {
		const f = await fixture();
		const run = await interrupted(f, { recorded: "approved" });
		const result = await f.respond({ run });
		expect(result.run.status).toBe("queued");
		expect(effects.event).not.toHaveBeenCalled();
		expect(effects.dispatch).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				childRunId: "held-run:approved:tedi-research",
			}),
		);
		expect(result.run.metadata?.homeDelegation).toMatchObject({
			resolutionStatus: "approved",
			resolvedAt: CUT_OFF_AT,
			resolvedBy: { type: "user", id: "operator" },
		});
		vi.clearAllMocks();
		await expect(f.respond({ run: await f.read() })).rejects.toBeInstanceOf(
			ORPCError,
		);
		expect(effects.dispatch).not.toHaveBeenCalled();
	});

	it("finishes a recorded rejection without dispatching", async () => {
		const f = await fixture();
		const run = await interrupted(f, { recorded: "rejected" });
		const result = await f.respond({ run, decision: "reject" });
		expect(result.run.status).toBe("canceled");
		expect(effects.event).not.toHaveBeenCalled();
		expect(effects.dispatch).not.toHaveBeenCalled();
	});

	it.each([
		["approved", "reject"],
		["rejected", "approve"],
	] as const)(
		"refuses the opposite decision over a recorded %s",
		async (recorded, decision) => {
			const f = await fixture();
			const run = await interrupted(f, { recorded });
			await expect(f.respond({ run, decision })).rejects.toMatchObject({
				code: "CONFLICT",
			});
			noEffects(f.writes);
		},
	);

	it("does not take over when a receipt appears after the claim was read", async () => {
		const f = await fixture();
		const run = await interrupted(f);
		// The cut-off resolver's receipt lands between the read and the takeover.
		const lookup = vi
			.spyOn(
				await import("@tedix/db/queries/kernel-runtime-events/reads"),
				"getKernelRuntimeEventById",
			)
			.mockImplementationOnce(async () => {
				await f.context.db.insert(kernelRuntimeEvents).values({
					id: recordedEventId,
					organizationId: ORG,
					conversationId: "home:test",
					runId: "held-run",
					kind: "approval.resolved",
					createdAt: CUT_OFF_AT,
					payload: { status: "approved" },
				});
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

describe("operator route authorization before delegation resolution", () => {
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
			createRouterClient(
				{ respond: respondApprovalRoute },
				{ context },
			).respond({ runId: f.run.id, decision: "reject" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		noEffects(f.writes);
	});
	it.each([
		"role = 'member'",
		"role = 'viewer'",
		"role = 'owner', status = 'deactivated'",
	])("refuses a member with %s even with tedis:update", async (membership) => {
		const f = await fixture();
		f.sqlite.exec(`UPDATE organization_members SET ${membership}`);
		await expect(
			f.client.respond({ runId: f.run.id, decision: "approve" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("owner or admin"),
		});
		noEffects(f.writes);
	});
	it("keeps the invocation alive until an approval's dispatch settles", async () => {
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
		expect(kept).toHaveLength(1);
		await expect(kept[0]).resolves.toBeUndefined();
		expect(effects.dispatch).toHaveBeenCalledTimes(1);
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
		f.sqlite
			.prepare("UPDATE kernel_runtime_runs SET metadata = ?")
			.run(JSON.stringify({ homePlan: plan }));
		return f;
	}
	it("promotes once without a known project and reuses the Work for a repeated selection", async () => {
		const f = await planFixture();
		const input = {
			organizationId: ORG,
			homeRunId: f.run.id,
			assignmentIds: ["assignment"],
			dispatch: false,
		};
		const first = await approveHomePlanAssignmentsCore(f.context, input);
		const second = await approveHomePlanAssignmentsCore(f.context, input);
		expect(first.assignments[0]).toMatchObject({
			status: "approved",
			childRunId: null,
		});
		expect(second.assignments[0]?.workItemId).toBe(
			first.assignments[0]?.workItemId,
		);
		expect(
			f.sqlite
				.prepare(
					"SELECT id, disposition, project_id, json_extract(metadata,'$.needsProject') AS needsProject FROM work_items",
				)
				.all(),
		).toEqual([
			{
				id: first.assignments[0]?.workItemId,
				disposition: "accepted",
				project_id: null,
				needsProject: 1,
			},
		]);
		expect(effects.dispatch).not.toHaveBeenCalled();
	});
	it("keeps the plan and run open until the last proposed assignment is rejected", async () => {
		const f = await planFixture(true);
		const first = await f.client.respond({
			runId: f.run.id,
			decision: "reject",
			assignmentIds: ["assignment"],
		});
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

		const last = await f.client.respond({
			runId: f.run.id,
			decision: "reject",
			assignmentIds: ["sibling"],
		});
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
			await approveHomePlanAssignmentsCore(f.context, {
				organizationId: ORG,
				homeRunId: f.run.id,
				assignmentIds: ["assignment"],
				dispatch: false,
			});
			f.writes.length = 0;

			await expect(
				f.client.respond({
					runId: f.run.id,
					decision: "reject",
					assignmentIds: ["assignment"],
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(f.writes).toEqual([]);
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

async function pendingWrite(
	f: Fixture,
	row: Partial<typeof tediApprovalRequests.$inferInsert> = {},
	payload: Record<string, unknown> = {},
) {
	await f.context.db.insert(tediApprovalRequests).values({
		id: "write-approval",
		tediId: "tedi-research",
		orgId: ORG,
		actionType: "home.tool_write",
		description: "Fictional document update",
		status: "pending",
		createdAt: AT,
		expiresAt: FAR,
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
	f.sqlite
		.prepare("UPDATE kernel_runtime_runs SET metadata = ?")
		.run(JSON.stringify({ approvalRequestId: "write-approval" }));
	f.writes.length = 0;
}
const approvalStatus = (f: Fixture) =>
	f.sqlite.prepare("SELECT status FROM tedi_approval_requests").get();

describe("write approval guards reached through respondApproval", () => {
	it.each(["approve", "reject"] as const)(
		"denies an operational member's direct %s before every effect",
		async (decision) => {
			const f = await fixture(["tedis:update"], "member");
			await pendingWrite(f);
			await expect(
				f.client.respond({ runId: f.run.id, decision }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			noEffects(f.writes);
			expect(approvalStatus(f)).toEqual({ status: "pending" });
		},
	);

	it.each([undefined, { title: "Final" }])(
		"does not accept a machine's tedi-write scope as approval authority (edits %j)",
		async (edits) => {
			const f = await fixture();
			await pendingWrite(f);
			const context = apiKeyContext({
				organizationId: ORG,
				scopes: ["tedis:write", "mcp:tedis.write"],
				env: f.context.env,
			});
			await expect(
				createRouterClient(
					{ respond: respondApprovalRoute },
					{ context },
				).respond({ runId: f.run.id, decision: "approve", edits }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			noEffects(f.writes);
		},
	);

	it.each(["os:approve", "settings:manage"])(
		"retains explicit approval authority for %s",
		async (permission) => {
			const f = await fixture([permission], "member");
			await pendingWrite(f);
			await f.client.respond({ runId: f.run.id, decision: "approve" });
			expect(approvalStatus(f)).toEqual({ status: "approved" });
			expect(effects.settle).toHaveBeenCalledOnce();
		},
	);

	it("refuses another organization's approval before the latch", async () => {
		const f = await fixture();
		await pendingWrite(f, { orgId: OTHER_ORG });
		await expect(
			f.client.respond({ runId: f.run.id, decision: "approve" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		noEffects(f.writes);
		expect(approvalStatus(f)).toEqual({ status: "pending" });
	});
});

describe.each(["write", "workstation attach", "durable Code Mode"] as const)(
	"%s approval conflicts through respondApproval",
	(target) => {
		async function park(
			f: Fixture,
			row: Partial<typeof tediApprovalRequests.$inferInsert> = {},
		) {
			const { id: homeRunId, conversationId } = f.run;
			if (target === "write") {
				await pendingWrite(f, row);
			} else if (target === "workstation attach") {
				await pendingWrite(f, {
					actionType: "workstation.attach",
					payload: {
						source: "home.workstation_attach",
						homeRunId,
						homeConversationId: conversationId,
						delegateToTediId: "tedi-research",
					},
					...row,
				});
			} else {
				f.sqlite.exec("UPDATE kernel_runtime_runs SET child_run_id = 'child'");
				await pendingWrite(f, {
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
		}

		it.each([
			{ status: "approved", expiresAt: FAR, message: /already "approved"/ },
			{
				status: "pending",
				expiresAt: "2000-01-01T00:00:00.000Z",
				message: /has expired/,
			},
		] as const)(
			"reports a conflict for a $status approval expiring $expiresAt",
			async ({ status, expiresAt, message }) => {
				const f = await fixture();
				await park(f, { status, expiresAt });
				await expect(
					f.client.respond({ runId: f.run.id, decision: "approve" }),
				).rejects.toMatchObject({
					code: "CONFLICT",
					message: expect.stringMatching(message),
				});
				noEffects(f.writes);
				expect(approvalStatus(f)).toEqual({ status });
			},
		);

		it("reports a conflict when the conditional update loses to another decision", async () => {
			const f = await fixture();
			await park(f);
			const runtime = vi.fn(async () => Response.json({ ok: true }));
			if (target === "durable Code Mode") {
				f.sqlite
					.prepare(
						"INSERT INTO tedis(id, organization_id, name, slug) VALUES (?, ?, ?, ?)",
					)
					.run("tedi-research", ORG, "Research", "research");
				f.context.env.SECRETS_MASTER_KEY = "test-key";
				f.context.env.TEDI_SERVICE = { fetch: runtime } as Fetcher;
			}
			// Simulate the other decision winning after the handler reads pending.
			f.sqlite.exec(`
				CREATE TRIGGER concurrent_approval BEFORE UPDATE OF status ON tedi_approval_requests
				WHEN OLD.status = 'pending' AND NEW.status = 'approved'
				BEGIN
					UPDATE tedi_approval_requests SET status = 'rejected' WHERE id = OLD.id;
					SELECT RAISE(IGNORE);
				END;
			`);
			await expect(
				f.client.respond({ runId: f.run.id, decision: "approve" }),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringContaining("Failed to resolve request"),
			});
			expect(approvalStatus(f)).toEqual({ status: "rejected" });
			expect(runtime).toHaveBeenCalledTimes(
				target === "durable Code Mode" ? 1 : 0,
			);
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

	it("atomically stores edits and audit before settling, preserving requester identity", async () => {
		const f = await fixture();
		await editable(f);
		await f.client.respond({
			runId: f.run.id,
			decision: "approve",
			edits: { title: "Final" },
		});
		const row = f.sqlite
			.prepare("SELECT payload, status FROM tedi_approval_requests")
			.get() as { payload: string; status: string };
		expect(row.status).toBe("approved");
		const stored = JSON.parse(row.payload);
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
		const audit = f.sqlite
			.prepare(
				"SELECT metadata FROM audit_delivery_outbox WHERE resource_id = 'write-approval'",
			)
			.get() as { metadata: string };
		expect(JSON.parse(audit.metadata)).toMatchObject({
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
	const eventId = `home:${ORG}:event:delegation.approval.resolved:${f.run.conversationId}:${f.run.id}:${AT}`;
	const workOrder = {
		...((f.run.metadata!.homeDelegation as Record<string, unknown>)
			.workOrder as Record<string, unknown>),
		status: "approved",
		executionRequirement: { ...requirement, surface },
	};
	await f.context.db.insert(workItems).values({
		id: "delegation-work",
		orgId: ORG,
		title: "Fictional bounded review",
		disposition: "accepted",
		version: 2,
		admissionSpecRevision: "fictional-spec",
		createdAt: AT,
		updatedAt: AT,
	});
	await f.context.db.insert(kernelRuntimeEvents).values({
		id: eventId,
		organizationId: ORG,
		conversationId: f.run.conversationId,
		runId: f.run.id,
		kind: "approval.resolved",
		delegatedTediId: "tedi-research",
		createdAt: AT,
		payload: {
			status: "approved",
			delegationWorkOrder: workOrder,
			resolvedBy: null,
		},
		runtimeMetadata: {
			source: "kernelRuntime.respondApproval",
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
	await f.context.db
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
		f.context.db.insert(runtimeSubmissions).values({
			id: `sub:${childRunId}`,
			organizationId: ORG,
			subjectKind: "tedi",
			subjectId: "tedi-research",
			runId: childRunId,
			sourceKind: "tedi_message",
			status: "running",
		});
	const cancel = () =>
		f.context.db
			.update(kernelRuntimeRuns)
			.set({ status: "canceled" })
			.where(eq(kernelRuntimeRuns.id, f.run.id));
	const hangDispatch = () => {
		let release!: (v: { childRunId: string; status: string }) => void;
		effects.dispatch.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		return () => release({ childRunId, status: "queued" });
	};
	return {
		...f,
		childRunId,
		pending,
		invoke,
		childSubmission,
		cancel,
		hangDispatch,
	};
}
const stoppedChild = (childRunId: string) =>
	expect(effects.stop).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ childRunId, delegatedTediId: "tedi-research" }),
	);

describe("native recorded approval single-send lifecycle", () => {
	it.each([
		{ waitUntil: true, outcome: "succeeded" },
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
			const writer = vi.spyOn(
				runQueries,
				"recordApprovedHomeDelegationResumeStopOutcome",
			);
			try {
				const result = await f.invoke();
				await Promise.all(f.pending);
				expect(result.run.status).toBe("canceled");
				expect(effects.dispatch).toHaveBeenCalledTimes(1);
				expect(effects.event).not.toHaveBeenCalled();
				stoppedChild(f.childRunId);
				expect((await f.read()).metadata?.homeDelegationResume).toMatchObject({
					observation: {
						outcome: "acknowledged",
						observedChildRunId: f.childRunId,
					},
					stopObservation: { completion: { outcome } },
				});
				expect(writer.mock.calls.map(([, receipt]) => receipt.outcome)).toEqual(
					["attempted", outcome],
				);
			} finally {
				writer.mockRestore();
			}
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
				const release = f.hangDispatch();
				const invocation = f.invoke();
				await vi.waitFor(() =>
					expect(effects.dispatch).toHaveBeenCalledTimes(1),
				);
				await vi.advanceTimersByTimeAsync(20_001);
				const first = await invocation;
				expect(first.run.metadata?.homeDelegationResume).toMatchObject({
					observation: { outcome: "unknown", observedChildRunId: null },
				});
				if (canceled) await f.cancel();
				await f.childSubmission();
				release();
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
			const release = f.hangDispatch();
			writer.mockRejectedValueOnce(
				new Error("fictional evidence database unavailable"),
			);
			const invocation = f.invoke();
			const rejected = expect(invocation).rejects.toThrow(
				"fictional evidence database unavailable",
			);
			await vi.waitFor(() => expect(effects.dispatch).toHaveBeenCalledTimes(1));
			await vi.advanceTimersByTimeAsync(20_001);
			await rejected;
			release();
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
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		// Seeds write a running Attempt directly; admission is not under test here.
		sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
		const context = apiKeyContext({
			organizationId: ORG,
			scopes: ["*"],
			env: {
				ENVIRONMENT: "test",
				DB: createD1Facade(sqlite),
			} as CloudflareEnv,
		});
		effects.workstation.mockResolvedValue({});
		// Home caller idempotency keys are not UUIDs; approval ids are UUID digests.
		const staleRunId = "home-attach-canceled";
		const validRunId = "home-attach-replacement";
		const staleId = await delegationWorkOrderApprovalRequestId(staleRunId);
		const validId = await delegationWorkOrderApprovalRequestId(validRunId);
		const attach = (id: string, homeRunId: string) => ({
			id,
			tediId: "tedi-research",
			orgId: ORG,
			actionType: "workstation.attach",
			description: "Approve certified Home workstation attachment",
			status: "pending" as const,
			createdAt: AT,
			expiresAt: FAR,
			payload: {
				source: "home.workstation_attach",
				homeRunId,
				homeConversationId: "home:attach",
				delegateToTediId: "tedi-research",
				requestPreview: "Attach the certified workstation",
				workOrder: {
					kind: "workstation.attach",
					targetTediId: "tedi-research",
					requestPreview: "Attach the certified workstation",
				},
			},
		});
		await context.db
			.insert(tediApprovalRequests)
			.values([attach(staleId, staleRunId), attach(validId, validRunId)]);
		const heldRun = (id: string, metadata: Record<string, unknown>) => ({
			id,
			organizationId: ORG,
			conversationId: "home:attach",
			status: "requires_approval" as const,
			createdAt: AT,
			updatedAt: AT,
			metadata,
		});
		await context.db.insert(kernelRuntimeRuns).values([
			heldRun(staleRunId, { approvalRequestId: staleId }),
			heldRun(validRunId, {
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
		const status = (id: string) =>
			sqlite
				.prepare("SELECT status FROM tedi_approval_requests WHERE id = ?")
				.get(id);

		const canceled = await kernel.cancelRun({
			runId: staleRunId,
			reason: "replaced by a new work order",
		});
		expect(canceled.run.status).toBe("canceled");
		expect(status(staleId)).toEqual({ status: "cancelled" });
		expect(status(validId)).toEqual({ status: "pending" });

		// The stale row survives as a cancelled audit record with its provenance.
		const audit = sqlite
			.prepare(
				"SELECT metadata FROM audit_delivery_outbox WHERE resource_id = ? AND action = 'approval.cancelled'",
			)
			.get(staleId) as { metadata: string };
		expect(JSON.parse(audit.metadata)).toMatchObject({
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
		await context.db.insert(workItems).values({
			id: "wi-attach",
			orgId: ORG,
			title: "Attach the certified workstation",
			disposition: "accepted",
			admissionSpecRevision: "fictional-spec",
			createdAt: AT,
			updatedAt: AT,
		});
		await context.db.insert(workAttempts).values({
			id: "attempt-attach",
			admissionId: "admission-attach",
			workItemId: "wi-attach",
			orgId: ORG,
			executorType: "tedi",
			executorId: "tedi-research",
			runId: workstationDispatchIdentity({
				homeRunId: validRunId,
				target: { id: "tedi-research" },
			}).runtimeRunId,
			runtimeState: "running",
			attemptNumber: 1,
			startedAt: AT,
			heartbeatAt: AT,
			expiresAt: FAR,
		});
		expect(await approvals.getById({ id: validId })).toMatchObject({
			status: "pending",
		});
		const approved = await kernel.respondApproval({
			runId: validRunId,
			decision: "approve",
		});
		expect(approved.run.status).toBe("queued");
		expect(effects.workstation).toHaveBeenCalledTimes(1);
		expect(status(validId)).toEqual({ status: "approved" });
	});
});
