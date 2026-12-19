import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import type { KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import type { BaseContext } from "../../orpc";
import {
	delegationApprovalEventSetDigest,
	resumeRecordedHomeDelegationApproval,
} from "./delegation-approval-resume";

const effects = vi.hoisted(() => ({
	events: vi.fn(),
	work: vi.fn(),
	readiness: vi.fn(),
	claim: vi.fn(),
	dispatch: vi.fn(),
}));
vi.mock("@tedix/db/queries/kernel-runtime-events/reads", () => ({
	listKernelRuntimeEvents: effects.events,
}));
vi.mock("@tedix/db/queries/kernel-home-delegation-resume-claim", () => ({
	claimApprovedHomeDelegationResume: effects.claim,
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", () => ({
	getWorkItemById: effects.work,
}));
vi.mock("@tedix/db/queries/work-items/readiness", () => ({
	deriveWorkItemReadiness: effects.readiness,
}));
vi.mock("./delegation-recommendation-approval", () => ({
	respondKernelDelegationRecommendationApprovalCore: effects.dispatch,
}));

const AT = "2026-01-01T00:00:00.000Z";
const EXPIRES = "2099-01-01T00:00:00.000Z";
const WORK = {
	id: "fictional-work",
	orgId: "fictional-org",
	version: 2,
	disposition: "accepted",
	admissionSpecRevision: "fictional-spec",
};
type ResumeInput = Parameters<typeof resumeRecordedHomeDelegationApproval>[1];

function fixture() {
	const workOrder = {
		targetTediId: "fictional-tedi",
		status: "draft",
		kind: "workstation.attach",
		sourceContent: "Review the selected fictional Work",
		budget: { maxToolCalls: 20 },
		executionRequirement: {
			surface: "workstation",
			requiredCapabilities: [],
			prohibitedSurfaces: [],
			fallbackSurface: null,
			satisfiable: true,
			reason: "operator selected",
		},
	};
	const hold = {
		decision: { mode: "needs_approval", reason: "human-reserved: credentials" },
		workOrder,
		expiresAt: EXPIRES,
	};
	const run = {
		id: "fictional-run",
		organizationId: WORK.orgId,
		conversationId: "fictional-conversation",
		status: "requires_approval",
		updatedAt: AT,
		latestEventAt: AT,
		childRunId: null,
		delegatedTediId: null,
		childConversationId: null,
		metadata: {
			redriveInput: { runtimeMetadata: { workItemId: WORK.id } },
			homeDelegation: hold,
		},
	} as unknown as KernelRuntimeRun;
	const event: KernelRuntimeEvent = {
		id: `home:fictional-org:event:delegation.approval.resolved:fictional-conversation:fictional-run:${AT}`,
		organizationId: run.organizationId,
		conversationId: run.conversationId,
		runId: run.id,
		createdAt: AT,
		kind: "approval.resolved",
		delegatedTediId: workOrder.targetTediId,
		payload: {
			status: "approved",
			resolvedBy: null,
			resolution: null,
			delegationWorkOrder: { ...workOrder, status: "approved" },
		},
		runtimeMetadata: {
			source: "kernelRuntime.respondApproval",
			dispatch: "home-delegation-approved",
		},
		runtimeBackend: "custom",
		runtimeExternalId: null,
		runtimeExternalUrl: null,
		childRunId: null,
		causeEventId: null,
		messageId: null,
		sequence: null,
		delta: null,
		traceId: "fictional-private-trace",
	};
	const input: ResumeInput = {
		runId: run.id,
		resumeOnly: true,
		approvalEventId: event.id,
		expectedWorkItemVersion: WORK.version,
	};
	const context = { db: {} } as BaseContext;
	effects.events.mockResolvedValue([event]);
	effects.claim.mockResolvedValue(run);
	return {
		run,
		hold,
		event,
		input,
		resume: (request = input) =>
			resumeRecordedHomeDelegationApproval(context, request, run),
	};
}

async function eventSetFixture(count = 2) {
	const f = fixture();
	const events = Array.from({ length: count }, (_, index) => {
		const createdAt = new Date(Date.parse(AT) + index * 1000).toISOString();
		return {
			...structuredClone(f.event),
			createdAt,
			id: f.event.id.replace(AT, createdAt),
		};
	});
	const latest = events.at(-1)!;
	f.run.updatedAt = latest.createdAt;
	f.run.latestEventAt = latest.createdAt;
	f.input.approvalEventId = latest.id;
	effects.events.mockResolvedValue([...events].reverse());
	const approvalEventSet = {
		eventIds: events.map((event) => event.id),
		digest: await delegationApprovalEventSetDigest({
			events,
			originalExpiresAt: EXPIRES,
		}),
	};
	return { ...f, events, approvalEventSet };
}

async function expectRefusal(result: Promise<unknown>, reason: RegExp) {
	await expect(result).rejects.toThrow(reason);
	expect(effects.claim).not.toHaveBeenCalled();
	expect(effects.dispatch).not.toHaveBeenCalled();
}

async function acknowledge(
	f: ReturnType<typeof fixture>,
	input: ResumeInput = f.input,
) {
	await f.resume(input);
	const [claim] = effects.claim.mock.calls;
	const { scopeDigest, expectedChildRunId, approvalEventSet } = claim![1];
	vi.clearAllMocks();
	const marker = {
		approvalEventId: input.approvalEventId,
		workItemId: WORK.id,
		workItemVersion: WORK.version,
		phase: "observed",
		scopeDigest,
		expectedChildRunId,
		...(approvalEventSet
			? { approvalEventSet: structuredClone(approvalEventSet) }
			: {}),
		observation: {
			outcome: "acknowledged",
			observedChildRunId: expectedChildRunId,
		},
	};
	f.run.status = "queued";
	f.run.childRunId = expectedChildRunId;
	f.run.delegatedTediId = f.event.delegatedTediId;
	f.run.metadata!.homeDelegationResume = marker;
	return marker;
}

beforeEach(() => {
	vi.resetAllMocks();
	effects.work.mockResolvedValue(WORK);
	effects.readiness.mockResolvedValue({ ready: true });
	effects.dispatch.mockResolvedValue({
		run: { id: "fictional-run" },
		assignments: [],
	});
});

describe("recorded operator delegation approval continuation", () => {
	it("claims the recorded Work revision and dispatches without inventing an actor", async () => {
		const f = fixture();
		await f.resume();
		expect(effects.claim).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				expectedUpdatedAt: AT,
				approvalEventId: f.event.id,
				workItemId: WORK.id,
				workItemVersion: WORK.version,
				admissionSpecRevision: WORK.admissionSpecRevision,
			}),
		);
		expect(effects.dispatch).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				approvedWorkItemId: WORK.id,
				recordedApproval: expect.objectContaining({
					eventId: f.event.id,
					resolvedBy: null,
				}),
			}),
		);
		expect(effects.dispatch.mock.calls[0]![1].resolvedBy).toBeUndefined();
	});

	it.each([
		["missing receipt", (f) => effects.events.mockResolvedValue([]), /absent/],
		[
			"wrong dispatch provenance",
			(f) => {
				f.event.runtimeMetadata!.dispatch = "untrusted";
			},
			/operator delegation/,
		],
		[
			"rejection",
			(f) => {
				f.event.payload!.status = "rejected";
			},
			/operator delegation/,
		],
		[
			"policy actor",
			(f) => {
				f.event.payload!.resolvedBy = {
					type: "policy",
					id: "fictional-policy",
				};
			},
			/operator decision/,
		],
		[
			"expired hold",
			(f) => {
				f.hold.expiresAt = AT;
			},
			/expired/,
		],
		[
			"changed work order",
			(f) => {
				f.event.payload!.delegationWorkOrder = {
					...f.hold.workOrder,
					status: "approved",
					budget: { maxToolCalls: 100 },
				};
			},
			/work order changed/,
		],
		[
			"conflicting Work binding",
			(f) => {
				f.run.metadata!.workItemId = "foreign-work";
			},
			/ambiguous/,
		],
		[
			"terminal parent",
			(f) => {
				f.run.status = "canceled";
			},
			/run changed/,
		],
		[
			"stale run latch",
			(f) => {
				f.run.updatedAt = "2026-01-01T00:00:01.000Z";
			},
			/run changed/,
		],
		[
			"changed Work revision",
			(f) => effects.work.mockResolvedValue({ ...WORK, version: 3 }),
			/Work version/,
		],
		[
			"missing Work approval",
			(f) =>
				effects.readiness.mockResolvedValue({
					ready: false,
					state: "missing_approval",
				}),
			/admission is blocked/,
		],
	] satisfies Array<
		[string, (f: ReturnType<typeof fixture>) => unknown, RegExp]
	>)(
		"refuses %s without claiming or dispatching",
		async (_name, change, reason) => {
			const f = fixture();
			change(f);
			await expectRefusal(f.resume(), reason);
		},
	);

	it.each([
		"organizationId",
		"runId",
		"conversationId",
		"delegatedTediId",
	] as const)("refuses a receipt bound to a different %s", async (field) => {
		const f = fixture();
		f.event[field] = "foreign";
		await expectRefusal(f.resume(), /another delegation/);
	});

	it("does not dispatch after a lost claim", async () => {
		const f = fixture();
		effects.claim.mockResolvedValue(null);
		await expect(f.resume()).rejects.toThrow(/won the continuation claim/);
		expect(effects.dispatch).not.toHaveBeenCalled();
	});

	it("does not retry a prepared claim with unknown effects", async () => {
		const f = fixture();
		f.run.metadata!.homeDelegationResume = {
			approvalEventId: f.event.id,
			workItemId: WORK.id,
			workItemVersion: WORK.version,
			phase: "dispatching",
		};
		await expectRefusal(f.resume(), /may already have effects/);
	});

	it("reads a late acknowledgment after cancellation without claiming or redispatching", async () => {
		const f = fixture();
		const marker = await acknowledge(f);
		f.run.status = "canceled";
		f.run.childRunId = null;
		f.run.delegatedTediId = null;
		f.run.metadata!.homeDelegationResume = {
			...marker,
			lateObservation: marker.observation,
			observation: { outcome: "unknown", observedChildRunId: null },
		};
		expect(await f.resume()).toMatchObject({
			run: { status: "canceled", childRunId: null },
			assignments: [],
		});
		expect(effects.claim).not.toHaveBeenCalled();
		expect(effects.dispatch).not.toHaveBeenCalled();
	});
});

describe("explicit approval event sets", () => {
	it("continues the largest supported set using the public replay digest", async () => {
		const f = await eventSetFixture(8);
		const { kernelStreamRow, buildRunEventStreamPage } =
			await import("./run-event-stream");
		const page = buildRunEventStreamPage(f.events.map(kernelStreamRow), {
			runId: f.run.id,
		});
		const wire = JSON.parse(JSON.stringify(page)) as typeof page;
		f.approvalEventSet.digest = await delegationApprovalEventSetDigest({
			events: wire.events,
			originalExpiresAt: EXPIRES,
		});
		await f.resume({ ...f.input, approvalEventSet: f.approvalEventSet });
		expect(effects.claim).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				approvalEventId: f.input.approvalEventId,
				approvalEventSet: {
					digest: f.approvalEventSet.digest,
					originalExpiresAt: EXPIRES,
					events: f.events,
				},
			}),
		);
		expect(effects.dispatch).toHaveBeenCalledTimes(1);
	});

	it("requires explicit selection when more than one receipt exists", async () => {
		const f = await eventSetFixture();
		await expectRefusal(f.resume(), /ambiguous/);
		expect(effects.events).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ limit: 2 }),
		);
	});

	it("refuses more approvals than the set can retain", async () => {
		const f = await eventSetFixture(9);
		await expectRefusal(
			f.resume({ ...f.input, approvalEventSet: f.approvalEventSet }),
			/event set is incomplete/,
		);
		// The query must see the extra receipt before it can reject overflow.
		expect(effects.events).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ limit: 9 }),
		);
	});

	it.each([
		["omits a receipt", (f) => f.approvalEventSet.eventIds.pop(), /incomplete/],
		[
			"reorders receipts",
			(f) => f.approvalEventSet.eventIds.reverse(),
			/reordered/,
		],
		[
			"selects a superseded receipt",
			(f) => {
				f.input.approvalEventId = f.events[0]!.id;
			},
			/superseded/,
		],
		[
			"changes the original expiry",
			(f) => {
				f.hold.expiresAt = "2098-01-01T00:00:00.000Z";
			},
			/digest differs/,
		],
		[
			"changes an earlier decision payload",
			(f) => {
				f.events[0]!.payload!.resolution = "Different note";
			},
			/payloads differ/,
		],
		[
			"includes an earlier untrusted producer",
			(f) => {
				f.events[0]!.runtimeMetadata!.source = "untrusted";
			},
			/operator delegation/,
		],
		[
			"includes an earlier noncanonical receipt",
			(f) => {
				f.events[0]!.id = "noncanonical";
				f.approvalEventSet.eventIds[0] = "noncanonical";
			},
			/identity is not canonical/,
		],
		[
			"exceeds the retained proof size",
			(f) => {
				f.events[0]!.runtimeMetadata!.retained = "x".repeat(256 * 1024);
			},
			/proof limit/,
		],
	] satisfies Array<
		[
			string,
			(f: Awaited<ReturnType<typeof eventSetFixture>>) => unknown,
			RegExp,
		]
	>)("refuses a set that %s", async (_name, change, reason) => {
		const f = await eventSetFixture();
		change(f);
		await expectRefusal(
			f.resume({ ...f.input, approvalEventSet: f.approvalEventSet }),
			reason,
		);
	});

	it("reads back a matching acknowledged set but refuses replay after a hidden receipt field changes", async () => {
		const f = await eventSetFixture();
		const input = { ...f.input, approvalEventSet: f.approvalEventSet };
		const marker = await acknowledge(f, input);
		expect(await f.resume(input)).toMatchObject({
			run: { childRunId: marker.expectedChildRunId },
			assignments: [],
		});
		f.events[0]!.traceId = "changed-after-snapshot";
		await expectRefusal(f.resume(input), /may already have effects/);
		expect(effects.readiness).not.toHaveBeenCalled();
	});
});
