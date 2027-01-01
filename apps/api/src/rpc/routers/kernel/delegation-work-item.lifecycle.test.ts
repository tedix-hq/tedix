import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { isWorkCreditStop } from "@tedix/api-contract/utils/work-credit-stop";
import { classifyDelegatedStop } from "./delegated-stop";
import { declaredDelegationOutcome } from "./delegation-outcome";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
	addWorkItemCommentIfAbsent: vi.fn(async () => ({ inserted: true })),
	cancelWorkItem: vi.fn(),
	readChildRunResultAndLiveness: vi.fn(),
	readSavedCloudPush: vi.fn(),
	startCloudPublish: vi.fn(),
	hasRefusedCloudPush: vi.fn(),
	readOrgDispatchPolicyLayer: vi.fn(),
	findWorkItemsBlockedBy: vi.fn(),
	completeWorkItem: vi.fn(),
	getWorkItemById: vi.fn(),
	listWorkItemAttempts: vi.fn(),
	listWorkItemEvidence: vi.fn(),
	settleWorkItemAttempt: vi.fn(),
	tediTaskTextChanged: vi.fn(async () => false),
	submitWorkItemEvidence: vi.fn(),
}));

vi.mock("@tedix/db/queries/work-items/cloud-push-handoff", () => ({
	readSavedCloudPush: mocks.readSavedCloudPush,
	hasRefusedCloudPush: mocks.hasRefusedCloudPush,
}));
vi.mock("./delegation-cloud-publish", () => ({
	startCloudPublish: mocks.startCloudPublish,
}));
vi.mock("./tedi-delegation-policy", async (real) => ({
	...(await real<object>()),
	readOrgDispatchPolicyLayer: mocks.readOrgDispatchPolicyLayer,
}));
vi.mock("./child-run-reads", async (real) => ({
	...(await real<object>()),
	readChildRunResultAndLiveness: mocks.readChildRunResultAndLiveness,
}));
vi.mock("@tedix/db/queries/work-items/relations", async (real) => ({
	...(await real<object>()),
	findWorkItemsBlockedBy: mocks.findWorkItemsBlockedBy,
}));
vi.mock("@tedix/db/queries/work-items/attempt-reads", async (real) => ({
	...(await real<object>()),
	listWorkItemAttempts: mocks.listWorkItemAttempts,
}));
vi.mock("@tedix/db/queries/work-items/attempt-settlement", async (real) => ({
	...(await real<object>()),
	settleWorkItemAttempt: mocks.settleWorkItemAttempt,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", async (real) => ({
	...(await real<object>()),
	tediTaskTextChanged: mocks.tediTaskTextChanged,
}));
vi.mock("@tedix/db/queries/work-items/expired-attempt-hand-in", () => ({
	handInExpiredAttempt: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/comments", async (real) => ({
	...(await real<object>()),
	addWorkItemCommentIfAbsent: mocks.addWorkItemCommentIfAbsent,
}));
vi.mock("@tedix/db/queries/work-items/work-item-cancel", async (real) => ({
	...(await real<object>()),
	cancelWorkItem: mocks.cancelWorkItem,
}));
vi.mock("@tedix/db/queries/work-items/work-item-complete", async (real) => ({
	...(await real<object>()),
	completeWorkItem: mocks.completeWorkItem,
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", async (real) => ({
	...(await real<object>()),
	getWorkItemById: mocks.getWorkItemById,
}));
vi.mock("@tedix/db/queries/work-items/evidence", async (real) => ({
	...(await real<object>()),
	listWorkItemEvidence: mocks.listWorkItemEvidence,
	submitWorkItemEvidence: mocks.submitWorkItemEvidence,
}));

import {
	type DelegationProofRefs,
	extractDelegationProofRefs,
} from "./delegation-proof";
import { disposeDelegationWorkItem } from "./delegation-disposal";
import { disposeTerminalDirectDelegationWorkItem } from "./delegation-terminal";

describe("delegation terminal refusal proof", () => {
	it.each([
		"[assistant]\n🔴 Blocked fail-closed: `start_assigned_work` returned **403 FORBIDDEN** — “Delegated execution is limited to Work Items assigned to this tedi.”\n\nNo attempt was admitted, so I did not provision or use a workstation, run tests/export, submit evidence, or settle the Work Item. The required corroboration and canonical `exported_tests` receipt are therefore missing.",
		"[assistant]\n**Outcome: blocked** — execution was not admitted.",
		"[assistant]\n403 FORBIDDEN: the execution request was denied.",
	])(
		"rejects a terminal refusal without runtime telemetry: %s",
		(transcript) => {
			const proof = extractDelegationProofRefs({ metadata: {}, transcript });
			expect(proof.hasProof).toBe(false);
			expect(proof.evidenceState).toBe("missing");
		},
	);

	it("preserves successful answer-only explanations of forbidden responses", () => {
		const proof = extractDelegationProofRefs({
			metadata: {},
			transcript:
				"[assistant]\nA 403 Forbidden response means the caller lacks permission. The blocked request should be retried only after access is granted.",
		});
		expect(proof.hasProof).toBe(true);
		expect(proof.evidenceState).toBe("verified");
	});
});

const NOW = "2026-08-21T12:00:00.000Z";
const WORK_ITEM_ID = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";

const wrapper = {
	id: WORK_ITEM_ID,
	orgId: "org-1",
	disposition: "accepted",
	requiredAuthorities: [],
	acceptanceContract: {
		version: 1,
		doneLooksLike:
			"The delegated tedi settled its Attempt with a durable result reference.",
	},
	metadata: {
		source: "kernelRuntime.directDelegation",
		childRunId: "child-1",
		requiredProofKind: null,
	},
};

const activeAttempt = {
	id: ATTEMPT_ID,
	runId: "child-1",
	executorType: "tedi",
	executorId: "tedi-1",
	runtimeState: "running",
	outcome: null,
	metadata: {},
};

const proof: DelegationProofRefs = {
	hasProof: true,
	evidenceState: "verified",
	terminalExecutionSucceeded: false,
	repoCommitSha: null,
	prRef: null,
	artifactRefs: ["artifact://child-result"],
	rationaleRef: null,
	transcript: "Outcome: succeeded",
};

type DisposeInput = Parameters<typeof disposeDelegationWorkItem>[1];
type TerminalInput = Parameters<
	typeof disposeTerminalDirectDelegationWorkItem
>[1];

function context(): BaseContext {
	return { db: {} } as BaseContext;
}

function dispose(overrides: Partial<DisposeInput> = {}) {
	return disposeDelegationWorkItem(context(), {
		childRunId: "child-1",
		childRunStatus: "completed",
		createdAt: NOW,
		delegatedTediId: "tedi-1",
		delegationError: null,
		organizationId: "org-1",
		proof,
		workItemId: WORK_ITEM_ID,
		...overrides,
	});
}

function disposeSucceeded(proofOverride: DelegationProofRefs = proof) {
	return dispose({
		declaredOutcome: declaredDelegationOutcome(proofOverride.transcript),
		proof: proofOverride,
	});
}

function disposeTerminal(
	status: TerminalInput["run"]["status"],
	preview: string | null,
	read: Record<string, unknown> = {},
	metadata: TerminalInput["metadata"] = {},
) {
	mocks.readChildRunResultAndLiveness.mockResolvedValue({
		transcript: null,
		liveness: null,
		stopReason: null,
		stop: null,
		declaredOutcome: null,
		readAvailable: false,
		...read,
	});
	return disposeTerminalDirectDelegationWorkItem(context(), {
		row: {
			id: "home-1",
			childRunId: "child-1",
			delegatedTediId: "tedi-1",
			organizationId: "org-1",
			metadata: { workItemId: WORK_ITEM_ID },
		} as TerminalInput["row"],
		run: { status } as TerminalInput["run"],
		createdAt: NOW,
		metadata,
		preview,
	});
}

function withAttempts(...rows: Record<string, unknown>[]) {
	mocks.listWorkItemAttempts.mockResolvedValue({
		data: rows.map((row) => ({ ...activeAttempt, ...row })),
		nextCursor: null,
	});
}

function withWorkItem(overrides: Record<string, unknown>) {
	mocks.getWorkItemById.mockResolvedValue({ ...wrapper, ...overrides });
}

const succeededAttempt = { runtimeState: "finished", outcome: "succeeded" };
const expiredAttempt = {
	runtimeState: "expired",
	outcome: "expired",
	finishedAt: NOW,
};

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.addWorkItemCommentIfAbsent.mockResolvedValue({ inserted: true });
	mocks.findWorkItemsBlockedBy.mockResolvedValue([]);
	withWorkItem({});
	withAttempts({});
	mocks.completeWorkItem.mockResolvedValue({
		...wrapper,
		disposition: "completed",
	});
});

describe("Home delegation evidence lifecycle", () => {
	it("hands a saved commit to the runner in auto mode without closing the Work", async () => {
		const handoff = {
			attemptId: ATTEMPT_ID,
			workVersion: 1,
			commitSha: "a".repeat(40),
			baseSha: "b".repeat(40),
			parts: 1,
		};
		mocks.readSavedCloudPush.mockResolvedValue(handoff);
		mocks.readOrgDispatchPolicyLayer.mockResolvedValue({
			autonomy: { version: 1, maxRisk: "high" },
		});
		expect(await dispose({ childRunStatus: "failed" })).toMatchObject({
			handedToRunner: true,
			workItemDisposition: "accepted",
			failureReason: null,
		});
		expect(mocks.settleWorkItemAttempt).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				attemptId: ATTEMPT_ID,
				outcome: "cancelled",
				cloudPushHandoff: handoff,
			}),
		);
		expect(mocks.completeWorkItem).not.toHaveBeenCalled();
	});

	it("keeps the Attempt live while the cloud publisher holds the commit", async () => {
		mocks.readSavedCloudPush.mockResolvedValue({ commitSha: "a".repeat(40) });
		mocks.readOrgDispatchPolicyLayer.mockResolvedValue({
			autonomy: { version: 1, maxRisk: "high" },
		});
		mocks.startCloudPublish.mockResolvedValue(true);
		expect(await dispose({ childRunStatus: "failed" })).toMatchObject({
			handedToRunner: true,
			cloudPublishing: true,
		});
		expect(mocks.settleWorkItemAttempt).not.toHaveBeenCalled();
	});

	it("leaves the Work open when no runner took the refused commit", async () => {
		mocks.hasRefusedCloudPush.mockResolvedValue(true);
		withAttempts(succeededAttempt);
		expect(await dispose({})).toMatchObject({
			outcome: "failed",
			workItemDisposition: "accepted",
			retryable: false,
		});
		expect(mocks.completeWorkItem).not.toHaveBeenCalled();
	});

	it.each(["failed", "canceled"] as const)(
		"settles canonical runtime %s even without an available final answer",
		async (status) => {
			const result = await disposeTerminal(
				status,
				"Provider failed before a final answer.",
			);
			const outcome = status === "canceled" ? "cancelled" : "failed";
			expect(result?.outcome).toBe(outcome);
			expect(mocks.settleWorkItemAttempt).toHaveBeenCalledWith(
				{},
				expect.objectContaining({
					attemptId: ATTEMPT_ID,
					executor: { type: "tedi", id: "tedi-1" },
					outcome,
				}),
			);
			expect(mocks.completeWorkItem).not.toHaveBeenCalled();
			expect(mocks.readChildRunResultAndLiveness).toHaveBeenCalledTimes(
				status === "canceled" ? 0 : 1,
			);
		},
	);

	it("does not settle when the authoritative result read is unavailable", async () => {
		await expect(
			disposeTerminal("completed", null, {}, { childTaskOutcome: "failed" }),
		).rejects.toThrow("task outcome is unavailable");
		expect(mocks.settleWorkItemAttempt).not.toHaveBeenCalled();
		expect(mocks.completeWorkItem).not.toHaveBeenCalled();
	});

	it.each([
		"Outcome: blocked\nExecution denied.",
		"Partial result: one part remains.",
		"[Turn stopped early: provider-call ceiling reached (10/10 steps)]",
	])("retains non-completion without depending on references: %s", (text) =>
		expect(
			dispose({
				childStop: classifyDelegatedStop({
					assistantText: text,
					structuredStopReason: null,
				}),
				proof: { ...proof, transcript: text },
			}),
		).resolves.toMatchObject({
			outcome: "failed",
			workItemDisposition: "accepted",
		}),
	);

	it.each(["completed", "failed"] as const)(
		"a blocked child (%s) settles as blocked with the reroute_to_home hint and the blocker as data",
		async (status) => {
			const text =
				"Blocked (missing_repository): no repository is connected for this worker yet.";
			await expect(
				dispose({
					childRunStatus: status,
					childStop: classifyDelegatedStop({
						assistantText: text,
						structuredStopReason: null,
					}),
					proof: { ...proof, transcript: text },
				}),
			).resolves.toMatchObject({
				outcome: "failed",
				workItemDisposition: "accepted",
				failureReason: "blocked",
				retryable: true,
				recoveryHints: ["reroute_to_home"],
				blocker: { kind: "missing_repository", source: "declared" },
			});
			const settled = mocks.settleWorkItemAttempt.mock.calls.at(-1)?.[1];
			expect(settled?.summary).toContain("could not start");
			expect(settled?.summary).toContain(
				"no repository is connected for this worker yet",
			);
			expect(settled?.summary).not.toMatch(
				/open_computer|repository_not_configured/,
			);
		},
	);

	it.each(["failed", "canceled"] as const)(
		"runtime %s takes precedence over a success declaration",
		async (status) => {
			await expect(
				dispose({
					childRunStatus: status,
					declaredOutcome: "succeeded",
					delegationError: "runtime failed",
				}),
			).resolves.toMatchObject({
				outcome: status === "canceled" ? "cancelled" : "failed",
			});
			expect(mocks.completeWorkItem).not.toHaveBeenCalled();
		},
	);

	it.each(["monthly_credit_limit_reached", "credits_set_aside"])(
		"keeps a task open for restart after %s and records the stop without billing figures",
		async (code) => {
			await expect(
				dispose({
					childRunStatus: "failed",
					delegationError: `Inference blocked by billing policy: ${code} — 3 credits left`,
				}),
			).resolves.toMatchObject({
				workItemDisposition: "accepted",
				retryable: true,
			});
			const settled = mocks.settleWorkItemAttempt.mock.calls.at(-1)?.[1];
			expect(settled?.summary).toContain(`(${code})`);
			expect(
				isWorkCreditStop({
					executorType: "tedi",
					runtimeState: "failed",
					summary: settled?.summary,
				}),
			).toBe(true);
			expect(settled?.summary).not.toContain("3 credits left");
		},
	);

	it.each(["failed", "needs_follow_up"] as const)(
		"settles a declared %s without treating local refs as task success",
		async (declared) => {
			const final = `Outcome: ${declared}\n\nVerification gate failed; I did not push.\n\nVerification output:\nFAIL: parent changes must produce an actual config.ts merge conflict\n\nThe local final candidate is a two-parent merge commit, but the required verifier rejected its merge-tree conflict evidence:\nrepo_commit 11683b627600b6fe2e5cfce0468f0cc13afe0e58\n\nPublished commit: none — I did not publish.`;
			const refs = extractDelegationProofRefs({
				metadata: {},
				transcript: `[assistant]\n${final}\n[artifact:workstation_process/job/stderr.log]`,
			});
			const result = await disposeTerminal("completed", final, {
				transcript: refs.transcript,
				declaredOutcome: declaredDelegationOutcome(final),
				readAvailable: true,
			});
			expect(result).toMatchObject({
				outcome: "failed",
				workItemDisposition: "accepted",
			});
			expect(mocks.settleWorkItemAttempt).toHaveBeenCalledOnce();
			expect(mocks.settleWorkItemAttempt).toHaveBeenCalledWith(
				{},
				expect.objectContaining({
					outcome: "failed",
					summary: expect.stringContaining("I did not push"),
					metadata: expect.objectContaining({
						declaredOutcome: declared,
						repoCommitSha: "11683b627600b6fe2e5cfce0468f0cc13afe0e58",
						artifactRefs: ["workstation_process/job/stderr.log"],
					}),
				}),
			);
			expect(mocks.completeWorkItem).not.toHaveBeenCalled();
			expect(mocks.submitWorkItemEvidence).not.toHaveBeenCalled();
		},
	);

	it("treats a success report without the required verification output as partial", async () => {
		await expect(
			dispose({
				childStop: {
					outcome: "partial",
					stopReason: "verification_missing",
					detail:
						"verification output missing (required: tedix -w tedix work approval-list)",
					steps: null,
					output: "Outcome: succeeded — fixed it.",
				},
			}),
		).resolves.toMatchObject({
			outcome: "failed",
			workItemDisposition: "accepted",
			failureReason: "partial_result",
			retryable: true,
		});
		expect(mocks.completeWorkItem).not.toHaveBeenCalled();
		const missing = expect.stringContaining("verification output missing");
		expect(mocks.settleWorkItemAttempt).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ outcome: "failed", summary: missing }),
		);
		expect(mocks.addWorkItemCommentIfAbsent).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ body: missing }),
		);
	});

	it.each([
		[
			"failed",
			{
				childStop: {
					outcome: "partial",
					stopReason: "reported_partial",
					detail: "The tedi reported a partial result",
					steps: null,
					output: "Partial result: two of three checks ran.",
				},
			},
		],
		["completed", { childStop: null, declaredOutcome: "needs_follow_up" }],
	] as const)(
		"writes a plain-English partial result for a %s child run",
		async (childRunStatus, overrides) => {
			withWorkItem({ title: "Run the certification for draft" });
			await dispose({ childRunStatus, ...overrides });
			const feedSentence =
				"The tedi finished part of “Run the certification for draft” and needs you to check the rest.";
			const settled = mocks.settleWorkItemAttempt.mock.calls[0]?.[1];
			expect(settled.metadata.feedSentence).toBe(feedSentence);
			expect(settled.summary.startsWith(feedSentence)).toBe(true);
			expect(settled.summary).not.toMatch(
				/partial_result|reported_partial|needs_follow_up|Outcome:|Delegated tedi/,
			);
		},
	);

	it("settles then completes without consulting the evidence plane", async () => {
		mocks.listWorkItemEvidence.mockRejectedValue(
			new Error("evidence read unavailable"),
		);
		mocks.submitWorkItemEvidence.mockRejectedValue(
			new Error("evidence write unavailable"),
		);
		await expect(disposeSucceeded()).resolves.toMatchObject({
			outcome: "succeeded",
			workItemDisposition: "completed",
		});
		expect(mocks.listWorkItemEvidence).not.toHaveBeenCalled();
		expect(mocks.submitWorkItemEvidence).not.toHaveBeenCalled();
		expect(
			mocks.settleWorkItemAttempt.mock.invocationCallOrder[0],
		).toBeLessThan(mocks.completeWorkItem.mock.invocationCallOrder[0]!);
	});

	it.each([activeAttempt, expiredAttempt])(
		"keeps the earlier answer without auto-completing a $runtimeState delegation",
		async (attempt) => {
			withAttempts(attempt);
			mocks.tediTaskTextChanged.mockResolvedValueOnce(true);
			await expect(disposeSucceeded()).resolves.toMatchObject({
				outcome: "succeeded",
				workItemDisposition: "accepted",
				answerForEarlierTaskText: true,
			});
			expect(mocks.completeWorkItem).not.toHaveBeenCalled();
			expect(mocks.addWorkItemCommentIfAbsent).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					body: expect.stringContaining(
						"This answer is for the earlier task text.",
					),
				}),
			);
		},
	);

	it.each(["check", "approval"] as const)(
		"leaves handed-in Work to its reviewer (%s)",
		async (reviewPolicy) => {
			withWorkItem({ handedInAt: NOW, reviewPolicy });
			await expect(disposeSucceeded()).resolves.toMatchObject({
				outcome: "succeeded",
				workItemDisposition: "accepted",
				pendingReview: { kind: reviewPolicy, workItemId: WORK_ITEM_ID },
			});
			expect(mocks.completeWorkItem).not.toHaveBeenCalled();
		},
	);

	it("does not complete when fenced settlement rejects a stale Attempt", async () => {
		mocks.settleWorkItemAttempt.mockRejectedValue(new Error("STALE_ATTEMPT"));
		await expect(disposeSucceeded()).rejects.toThrow("STALE_ATTEMPT");
		expect(mocks.completeWorkItem).not.toHaveBeenCalled();
	});

	it("completes idempotently from the exact settled Attempt without evidence", async () => {
		withAttempts(succeededAttempt);
		mocks.listWorkItemEvidence.mockRejectedValue(
			new Error("evidence unavailable"),
		);
		await expect(disposeSucceeded()).resolves.toMatchObject({
			outcome: "succeeded",
			workItemDisposition: "completed",
		});
		expect(mocks.settleWorkItemAttempt).not.toHaveBeenCalled();
		expect(mocks.listWorkItemEvidence).not.toHaveBeenCalled();
		expect(mocks.completeWorkItem).toHaveBeenCalledOnce();
	});

	it("does not repeat settlement or completion after reconciliation converges", async () => {
		withAttempts(succeededAttempt);
		withWorkItem({ disposition: "completed" });
		await expect(disposeSucceeded()).resolves.toMatchObject({
			outcome: "succeeded",
			workItemDisposition: "completed",
		});
		expect(mocks.settleWorkItemAttempt).not.toHaveBeenCalled();
		expect(mocks.completeWorkItem).not.toHaveBeenCalled();
	});

	it.each([
		[
			"a settled attempt owned by a different executor",
			[{ ...succeededAttempt, executorId: "different-tedi" }],
		],
		[
			"an expired attempt from another run or executor",
			[
				{ ...expiredAttempt, runId: "child-0" },
				{ ...expiredAttempt, executorId: "different-tedi" },
			],
		],
	])("rejects %s as the attempt fence", async (_label, rows) => {
		withAttempts(...rows);
		await expect(disposeSucceeded()).rejects.toThrow(
			"exact active, previously succeeded, or lease-expired attempt fence",
		);
		expect(mocks.listWorkItemEvidence).not.toHaveBeenCalled();
		expect(mocks.completeWorkItem).not.toHaveBeenCalled();
	});

	it.each(["code", "terminal_execution"])(
		"keeps %s references as metadata rather than completion prerequisites",
		async (requiredProofKind) => {
			withWorkItem({ metadata: { ...wrapper.metadata, requiredProofKind } });
			await expect(
				disposeSucceeded({
					...proof,
					repoCommitSha: null,
					terminalExecutionSucceeded: false,
					artifactRefs: [],
				}),
			).resolves.toMatchObject({
				outcome: "succeeded",
				workItemDisposition: "completed",
			});
		},
	);

	it("records a failed child against an expired attempt without re-settling it", async () => {
		withAttempts(expiredAttempt);
		await expect(
			dispose({
				childRunStatus: "failed",
				delegationError:
					"Runtime dropped before emitting a terminal event. Auto-failed by orphan sweep.",
			}),
		).resolves.toMatchObject({
			outcome: "failed",
			workItemDisposition: "accepted",
			failureReason: "delegation_failed",
		});
		expect(mocks.settleWorkItemAttempt).not.toHaveBeenCalled();
		expect(mocks.completeWorkItem).not.toHaveBeenCalled();
		expect(mocks.cancelWorkItem).not.toHaveBeenCalled();
		expect(mocks.addWorkItemCommentIfAbsent).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				body: expect.stringContaining("orphan sweep"),
				metadata: expect.objectContaining({
					attemptLeaseExpired: true,
					failureReason: "delegation_failed",
				}),
			}),
		);
	});

	it("shows the answer on Work a person gave a tedi, and not on a chat's wrapper", async () => {
		const answer = "Start at the lake.\nWalk to the mill.";
		const saved = () =>
			mocks.settleWorkItemAttempt.mock.calls.at(-1)?.[1].summary;
		withWorkItem({ metadata: { source: "user.created" } });
		await dispose({ answer: `Outcome: succeeded\n${answer}` });
		expect(saved()).toBe(answer);
		expect(mocks.addWorkItemCommentIfAbsent).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({ body: answer }),
		);
		await dispose({ answer: "x".repeat(9_000) });
		expect(saved()).toHaveLength(4_000);
		expect(saved()).toContain("Only its start is shown here.");
		withWorkItem({});
		await dispose({ answer });
		expect(saved()).not.toContain("lake");
	});

	it("does not auto-complete a reused canonical Work Item", async () => {
		withWorkItem({ metadata: { source: "user.created" } });
		await expect(disposeSucceeded()).resolves.toMatchObject({
			outcome: "succeeded",
			workItemDisposition: "accepted",
		});
		expect(mocks.settleWorkItemAttempt).toHaveBeenCalledOnce();
		expect(mocks.submitWorkItemEvidence).not.toHaveBeenCalled();
		expect(mocks.completeWorkItem).not.toHaveBeenCalled();
	});

	it("returns a canceled canonical reuse to accepted from the attempt marker", async () => {
		withWorkItem({ metadata: { source: "user.created" } });
		withAttempts({ metadata: { canonicalWorkItemReuse: true } });
		await expect(
			dispose({ childRunStatus: "canceled" }),
		).resolves.toMatchObject({
			outcome: "cancelled",
			workItemDisposition: "accepted",
			failureReason: null,
			retryable: true,
		});
		expect(mocks.cancelWorkItem).not.toHaveBeenCalled();
		expect(mocks.settleWorkItemAttempt).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ outcome: "cancelled" }),
		);
	});

	it.each(["missing", "unknown"] as const)(
		"does not make %s proof a completion prerequisite",
		async (evidenceState) => {
			await expect(
				disposeSucceeded({
					...proof,
					hasProof: false,
					evidenceState,
					artifactRefs: [],
				}),
			).resolves.toMatchObject({
				outcome: "succeeded",
				workItemDisposition: "completed",
				failureReason: null,
			});
			expect(mocks.submitWorkItemEvidence).not.toHaveBeenCalled();
			expect(mocks.settleWorkItemAttempt).toHaveBeenCalledWith(
				{},
				expect.objectContaining({ outcome: "succeeded" }),
			);
			expect(mocks.completeWorkItem).toHaveBeenCalledOnce();
		},
	);

	it("retains terminal execution telemetry in the settled Attempt", async () => {
		withWorkItem({
			metadata: {
				...wrapper.metadata,
				requiredProofKind: "terminal_execution",
			},
		});
		await disposeSucceeded({
			...proof,
			terminalExecutionSucceeded: true,
			artifactRefs: [],
		});
		expect(mocks.settleWorkItemAttempt).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				metadata: expect.objectContaining({
					terminalExecutionSucceeded: true,
					proof: "child-run:child-1",
				}),
			}),
		);
		expect(mocks.submitWorkItemEvidence).not.toHaveBeenCalled();
	});
});
