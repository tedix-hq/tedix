import type { KernelRuntimeEvent } from "@tedix/api-contract/schemas/kernel-runtime";
import { buildBodyExecutionResult } from "@tedix/api-contract/utils/body-execution-result";
import { createCoreStore } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { classifyDelegatedStop } from "./delegated-stop";
import { delegationVerifyCommand } from "./delegation-verification";
import { renderDelegationWorkOrderMessage } from "./delegation-request";
import { recordKernelTraceEvidence } from "./kernel-trace-recording";

const mocks = vi.hoisted(() => ({
	getApprovalRequestById: vi.fn(),
	createApprovalRequest: vi.fn(),
	ensureActiveKernelHarnessVersion: vi.fn(),
	recordHarnessSubjectTraceBundle: vi.fn(),
}));

vi.mock("@tedix/db/queries/approval-reads", () => ({
	getApprovalRequestById: mocks.getApprovalRequestById,
}));
vi.mock("@tedix/db/queries/approvals/create", () => ({
	createApprovalRequest: mocks.createApprovalRequest,
}));

vi.mock("@tedix/db/queries/harness-version/trace-bundles", () => ({
	recordHarnessSubjectTraceBundle: mocks.recordHarnessSubjectTraceBundle,
}));

vi.mock("../../../services/harness-persistence", () => ({
	ensureActiveKernelHarnessVersion: mocks.ensureActiveKernelHarnessVersion,
}));

vi.mock("@tedix/db/core-store/client", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: vi.fn(),
}));

import {
	ensureWorkstationAttachApprovalRequest,
	homeWorkstationAttachPayload,
	recordWorkstationAttachKernelTraceBundle,
	workstationAttachWorkOrder,
} from "./workstation-attach";

const DB = {} as const;
const context = { db: DB } as unknown as BaseContext;

function makeEvent(id: string): KernelRuntimeEvent {
	return { id } as unknown as KernelRuntimeEvent;
}

beforeEach(() => {
	vi.resetAllMocks();
});

describe("workstationAttachWorkOrder", () => {
	const baseInput = {
		approvalRequestId: "appr-1",
		content: "Implement the accepted repository task.",
		delegateToTediId: "tedi-cto",
		runId: "run-9",
	};

	function render(workOrder: ReturnType<typeof workstationAttachWorkOrder>) {
		return renderDelegationWorkOrderMessage({
			workOrder,
			fallbackContent: "Fallback request",
			fallbackWorkOrderId: "unused-fallback",
			label: "WORKSTATION",
		});
	}

	it("preserves a canonical repository execution requirement", () => {
		const workOrder = workstationAttachWorkOrder({
			...baseInput,
			workItemId: "wi-repo",
			executionRequirement: {
				surface: "workstation",
				requiredCapabilities: ["repository_edit", "tests", "process"],
				fallbackSurface: null,
				prohibitedSurfaces: ["native", "managed_job"],
				satisfiable: true,
				reason: "the canonical Work Item requires repository execution",
			},
		});

		expect(workOrder.executionRequirement).toMatchObject({
			surface: "workstation",
			requiredCapabilities: ["repository_edit", "tests", "process"],
			prohibitedSurfaces: ["native", "managed_job"],
		});
	});

	it("preserves the verification command through dispatch and stop classification", () => {
		const verifyCommand = "git ls-remote origin HEAD";
		const wo = workstationAttachWorkOrder({
			...baseInput,
			workItemId: "wi-7",
			verifyCommand,
		});
		expect(render(wo)).toContain(
			`run this exact command in your own environment: ${verifyCommand}`,
		);
		expect(
			classifyDelegatedStop({
				assistantText: "Outcome: succeeded\nRepository is accessible.",
				structuredStopReason: null,
				verifyCommand: delegationVerifyCommand({ delegationWorkOrder: wo }),
			}),
		).toMatchObject({ outcome: "partial", stopReason: "verification_missing" });
	});

	it("only promises Work Attempt renewal for assigned Work without inventing a deadline", () => {
		const assigned = render(
			workstationAttachWorkOrder({ ...baseInput, workItemId: "wi-7" }),
		);
		const renewal = "the runtime renews the exact assigned Work Attempt";
		expect(assigned).toContain(renewal);
		expect(assigned).toContain("stop if its authority expires or is revoked");
		expect(assigned).not.toContain("Deadline (soft):");
		expect(render(workstationAttachWorkOrder(baseInput))).not.toContain(
			renewal,
		);
	});

	it("dispatches the full request exactly once with the approval-bound target", () => {
		const content =
			"Review only the assigned candidate.\n" +
			"Retain each command receipt and its original outcome.\n".repeat(1_000) +
			"Final instruction: preserve the unpublished change; do not deploy.";
		const workOrder = workstationAttachWorkOrder({ ...baseInput, content });
		expect(workOrder).toMatchObject({
			approvalRequestId: "appr-1",
			kind: "workstation.attach",
			status: "requires_approval",
			authorityMode: "shadow",
			targetTediId: "tedi-cto",
		});
		const message = render(workOrder);
		expect(message.split(content)).toHaveLength(2);
		expect(message).toContain(`Source request:\n${content}\n`);
	});
});

describe("homeWorkstationAttachPayload", () => {
	const payload = {
		source: "home.workstation_attach",
		homeRunId: "run-9",
		homeConversationId: "home:main",
		delegateToTediId: "tedi-cto",
	};

	it.each([
		{ reason: "non-object", value: null },
		{
			reason: "wrong source",
			value: { ...payload, source: "home.delegation" },
		},
		{ reason: "missing run", value: { ...payload, homeRunId: undefined } },
	])("rejects $reason approval payloads", ({ value }) => {
		expect(homeWorkstationAttachPayload(value)).toBeNull();
	});
});

describe("ensureWorkstationAttachApprovalRequest", () => {
	const baseInput = {
		approvalRequestId: "run-9",
		content: "build the thing",
		conversationId: "home:main",
		createdAt: "2026-07-01T00:00:00.000Z",
		delegateToTediId: "tedi-cto",
		organizationId: "org-1",
		runId: "run-9",
		workOrder: { id: "work-order:run-9" },
	};

	it("returns the existing request without re-creating it (idempotent)", async () => {
		mocks.getApprovalRequestById.mockResolvedValue({ id: "run-9" });
		const result = await ensureWorkstationAttachApprovalRequest(
			context,
			baseInput,
		);
		expect(result).toEqual({ id: "run-9" });
		expect(mocks.createApprovalRequest).not.toHaveBeenCalled();
	});

	it.each([
		{ ttlHours: undefined, expiresAt: "2026-07-02T00:00:00.000Z" },
		{ ttlHours: 2, expiresAt: "2026-07-01T02:00:00.000Z" },
	])(
		"persists a scoped attach approval (ttlHours=$ttlHours)",
		async ({ ttlHours, expiresAt }) => {
			mocks.getApprovalRequestById.mockResolvedValue(null);
			await ensureWorkstationAttachApprovalRequest(context, {
				...baseInput,
				ttlHours,
			});
			expect(mocks.createApprovalRequest).toHaveBeenCalledExactlyOnceWith(
				DB,
				expect.objectContaining({
					actionType: "workstation.attach",
					tediId: "tedi-cto",
					orgId: "org-1",
					expiresAt,
				}),
			);
			const [, request] = mocks.createApprovalRequest.mock.calls[0]!;
			expect(homeWorkstationAttachPayload(request.payload)).toEqual({
				homeRunId: "run-9",
				homeConversationId: "home:main",
				delegateToTediId: "tedi-cto",
				workOrder: { id: "work-order:run-9" },
			});
		},
	);
});

describe("kernel trace records held past the response", () => {
	afterEach(() => vi.useRealTimers());

	const SLOW_MS = 10_000;
	const kernelVersion = {
		id: "hv-1",
		subjectKind: "kernel",
		subjectId: "kernel:org-1",
	} as const;

	// The trace work starts in a Postgres request scope and settles after the
	// scope's untracked-work grace; its record must still see an open client.
	async function recordAfterResponse(
		start: (whenRecorded: () => void) => Promise<void>,
	): Promise<boolean> {
		vi.useFakeTimers();
		const close = vi.fn().mockResolvedValue(undefined);
		vi.mocked(createCoreStore).mockResolvedValue({
			db: {} as never,
			close,
		});
		let recordedWhileOpen = false;
		const scheduled: Promise<unknown>[] = [];
		await withCoreStore(
			{ CORE_STORE: "postgres" },
			() => {
				void start(() => {
					recordedWhileOpen = close.mock.calls.length === 0;
				});
			},
			(promise) => scheduled.push(promise),
		);
		await vi.advanceTimersByTimeAsync(SLOW_MS * 2);
		await Promise.all(scheduled);
		expect(close).toHaveBeenCalledOnce();
		return recordedWhileOpen;
	}

	const slow = () => new Promise((resolve) => setTimeout(resolve, SLOW_MS));

	it("keeps the client open for the kernel turn trace bundle", async () => {
		const recorded = await recordAfterResponse((whenRecorded) =>
			recordKernelTraceEvidence({
				kernelHarnessVersion: kernelVersion as never,
				traceBundleId: "run-9:bundle",
				recordKernelTraceBundle: async () => {
					await slow();
					whenRecorded();
				},
				errorMessage: String,
				organizationId: "org-1",
				conversationId: "home:main",
				runId: "run-9",
				createdAt: "2026-07-01T00:00:02.000Z",
				assistantEventId: "evt-assistant",
				terminalEventId: "evt-terminal",
				runRowMetadata: {},
				kernelResult: null,
				assistantContent: "Done",
				bodyExecutionResult: buildBodyExecutionResult({
					bodyKind: "kernel",
					status: "completed",
					runId: "run-9",
					tediId: null,
					orgId: "org-1",
					conversationId: "home:main",
					harnessVersionId: "hv-1",
					traceBundleId: "run-9:bundle",
					startedAt: "2026-07-01T00:00:00.000Z",
					endedAt: "2026-07-01T00:00:02.000Z",
					summary: "Done",
				}),
				outcome: "success",
				routerVersion: null,
				contextManifest: {},
			}),
		);
		expect(recorded).toBe(true);
	});

	it("records the workstation attach trace bundle before closing the client", async () => {
		const recorded = await recordAfterResponse((whenRecorded) => {
			mocks.ensureActiveKernelHarnessVersion.mockImplementation(async () => {
				await slow();
				return { version: kernelVersion, bumped: false };
			});
			mocks.recordHarnessSubjectTraceBundle.mockImplementation(whenRecorded);
			return recordWorkstationAttachKernelTraceBundle(context, {
				approvalRequestId: null,
				assistantContent: "   Attached   the   workstation   ",
				assistantEvent: makeEvent("evt-assistant"),
				autoApprovedAttach: true,
				childRunId: "child-1",
				completedAt: "2026-07-01T00:00:02.000Z",
				conversationId: "home:main",
				delegatedTediId: "tedi-cto",
				dispatchPolicy: null,
				organizationId: "org-1",
				runId: "run-9",
				startedAt: "2026-07-01T00:00:00.000Z",
				terminalEvent: makeEvent("evt-terminal"),
				workItemId: null,
				workstationDispatchNow: true,
			});
		});
		expect(recorded).toBe(true);
		expect(
			mocks.recordHarnessSubjectTraceBundle,
		).toHaveBeenCalledExactlyOnceWith(
			DB,
			expect.objectContaining({
				orgId: "org-1",
				harnessVersionId: "hv-1",
				outcome: "success",
				summary: "Attached the workstation",
				eventIds: ["evt-assistant", "evt-terminal"],
			}),
		);
	});
});
