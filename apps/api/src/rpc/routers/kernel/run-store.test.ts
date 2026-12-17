import type {
	HomePlan,
	HomePlanAssignment,
} from "@tedix/api-contract/schemas/kernel-runtime";
import { homeRuntimeEventId } from "@tedix/api-contract/utils/runtime-events";
import type { kernelRuntimeRuns } from "@tedix/db/schema";
import * as runReads from "@tedix/db/queries/kernel-run-reads";
import * as runUpdates from "@tedix/db/queries/kernel-run-updates";
import type { BaseContext } from "../../orpc";
import { describe, expect, it, vi } from "vite-plus/test";
import { asyncCompletionAssistantMessageId } from "./kernel-event-rows";
import { reconcileHomePlanWithChildStatuses } from "./run-store-plan";
import { reconcileHomeRunRowsFromChildStatus } from "./run-store-reconciliation";
import {
	homeDelegationCompletionContent,
	plainDelegationFailureContent,
	homeDelegationProofMetadata,
	homeDelegationVerdictMetadata,
} from "./run-store-content";
import { normalizeHomeRunRecord } from "./run-store-normalization";
import { childRunStatusKey } from "./runtime-shared";

type RunRow = typeof kernelRuntimeRuns.$inferSelect;

const NOW = "2026-07-01T00:00:00.000Z";

function makeRunRow(overrides: Partial<RunRow> = {}): RunRow {
	return {
		id: "run-1",
		organizationId: "org-1",
		conversationId: "home:main",
		status: "running",
		inputMessageId: null,
		outputMessageId: null,
		delegatedTediId: null,
		childRunId: null,
		childConversationId: null,
		progressValue: null,
		progressLabel: null,
		progressDetail: null,
		latestEventAt: null,
		latestEventKind: null,
		preview: null,
		runtimeBackend: "custom",
		runtimeExternalId: "run-1",
		runtimeExternalUrl: null,
		runtimeMetadata: {},
		metadata: {},
		startedAt: NOW,
		completedAt: null,
		createdAt: NOW,
		updatedAt: NOW,
		...overrides,
	} as unknown as RunRow;
}

function makeChildSummary(
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		childRunStatus: "running",
		childRunPreview: null,
		childRunLatestEventAt: null,
		childRunLatestEventKind: null,
		childRunTerminalAt: null,
		childRunEventCount: 1,
		...overrides,
	};
}

function makeAssignment(
	overrides: Partial<HomePlanAssignment> = {},
): HomePlanAssignment {
	return {
		id: "assignment-1",
		ownerTediId: "tedi-cto",
		ownerLabel: "CTO",
		routeKind: "agent",
		objective: "ship the thing",
		expectedEvidence: [],
		risk: "low",
		confidence: 0.9,
		requiresApproval: true,
		required: true,
		status: "queued",
		...overrides,
	};
}

function makePlan(overrides: Partial<HomePlan> = {}): HomePlan {
	return {
		id: "plan-1",
		status: "dispatching",
		summary: "a plan",
		source: "kernelRuntime.plan.v0",
		createdAt: NOW,
		assignments: [],
		attentionRoutes: [],
		dependencies: [],
		...overrides,
	};
}

describe("normalizeHomeRunRecord", () => {
	it("explains an interrupted reply while retaining its exact diagnostic separately", () => {
		const diagnostic =
			"runtime crash — kernel DO eviction with no terminal run status before crash-lease expiry";
		const row = makeRunRow({
			status: "failed",
			progressValue: 48,
			progressLabel: "Crashed",
			progressDetail: diagnostic,
			completedAt: NOW,
		});
		const run = normalizeHomeRunRecord(row);
		expect(run.status).toBe("failed");
		expect(run.progress).toEqual({
			current: 100,
			total: 100,
			label: "Interrupted",
			detail: "This reply was interrupted. Try again to continue.",
		});
		expect(run.metadata?.progressDiagnostic).toEqual({
			label: "Crashed",
			detail: diagnostic,
		});
		expect(row.progressDetail).toBe(diagnostic);
	});

	it("retains the declared task failure separately from runtime completion", () => {
		const row = makeRunRow({
			delegatedTediId: "tedi-cto",
			childRunId: "child-1",
		});
		const summaries = new Map([
			[
				childRunStatusKey("tedi-cto", "child-1"),
				makeChildSummary({
					childRunStatus: "completed",
					childTaskOutcome: "failed",
					childRunPreview: "Outcome: failed\nI did not publish.",
				}),
			],
		]);
		const run = normalizeHomeRunRecord(row, summaries);
		expect(run.status).toBe("completed");
		expect(run.metadata).toMatchObject({ childTaskOutcome: "failed" });
	});

	it("derives status/preview/completedAt from the child summary for a delegated run", () => {
		const terminalAt = "2026-07-01T01:00:00.000Z";
		const childKey = childRunStatusKey("tedi-cto", "child-1");
		const run = normalizeHomeRunRecord(
			makeRunRow({
				status: "running",
				delegatedTediId: "tedi-cto",
				childRunId: "child-1",
				childConversationId: "child:conv",
				preview: "stale row preview",
				metadata: { delegationStatus: "queued" },
			}),
			new Map([
				[
					childKey,
					makeChildSummary({
						childRunStatus: "completed",
						childRunPreview: "child done",
						childRunTerminalAt: terminalAt,
						childRunLatestEventAt: terminalAt,
						childRunLatestEventKind: "run.completed",
						childRunEventCount: 3,
					}),
				],
			]),
		);
		// Terminal child status wins over the row's own "running".
		expect(run.status).toBe("completed");
		// Preview + terminal timestamp come from the child summary, not the row.
		expect(run.metadata?.childRunPreview).toBe("child done");
		expect(run.completedAt).toBe(terminalAt);
		expect(run.updatedAt).toBe(terminalAt);
		expect(run.childRunId).toBe("child-1");
		expect(run.metadata?.childConversationId).toBe("child:conv");
		expect(run.metadata?.childRunStatus).toBe("completed");
		expect(run.metadata?.delegationStatus).toBe("completed");
	});

	it.each(["cached running", "late completed"])(
		"keeps parent cancellation authoritative with %s child evidence",
		(evidence) => {
			const canceledAt = "2026-07-01T01:00:00.000Z";
			const childAt =
				evidence === "cached running" ? NOW : "2026-07-01T02:00:00.000Z";
			const child = makeChildSummary({
				childRunStatus: evidence === "cached running" ? "running" : "completed",
				childRunPreview: "child output",
				childRunLatestEventAt: childAt,
				childRunTerminalAt: evidence === "late completed" ? childAt : null,
			});
			const row = makeRunRow({
				status: "canceled",
				delegatedTediId: "tedi-cto",
				childRunId: "child-1",
				preview: "Home run canceled by operator: stop",
				completedAt: canceledAt,
				updatedAt: canceledAt,
				progressValue: 100,
				progressLabel: "Stopped",
				progressDetail: "no runtime events",
				metadata: child,
			});
			const summaries =
				evidence === "late completed"
					? new Map([[childRunStatusKey("tedi-cto", "child-1"), child]])
					: new Map();
			for (let read = 0; read < 2; read += 1) {
				const run = normalizeHomeRunRecord(row, summaries);
				expect(run).toMatchObject({
					status: "canceled",
					completedAt: canceledAt,
					updatedAt: canceledAt,
					progress: {
						current: 100,
						total: 100,
						label: "Stopped",
						detail: "no runtime events",
					},
					metadata: {
						childRunPreview: row.preview,
						childRunStatus: child.childRunStatus,
						delegationStatus: "canceled",
						childRunLatestEventAt: childAt,
					},
				});
			}
		},
	);

	it.each(["failed", "completed"] as const)(
		"preserves a %s parent over cached child progress",
		(status) => {
			const settledAt = "2026-07-01T01:00:00.000Z";
			const row = makeRunRow({
				status,
				delegatedTediId: "worker",
				childRunId: "child",
				preview: "The delegated run ended",
				completedAt: settledAt,
				updatedAt: settledAt,
				progressValue: 100,
				progressLabel: "Settled",
				metadata: {
					...makeChildSummary(),
					kernelReconciliation: {
						action: "propagate_child_failure",
						at: settledAt,
					},
				},
			});
			expect(normalizeHomeRunRecord(row)).toMatchObject({
				status,
				completedAt: settledAt,
				updatedAt: settledAt,
				progress: { current: 100, label: "Settled" },
			});
		},
	);

	it("does not overwrite a terminal parent when an older reconciliation loses its compare-and-set", async () => {
		const row = makeRunRow({ delegatedTediId: "worker", childRunId: "child" });
		const settled = { ...row, status: "failed", completedAt: NOW };
		const transition = vi
			.spyOn(runUpdates, "transitionKernelRuntimeRunStatus")
			.mockResolvedValue(false);
		const read = vi
			.spyOn(runReads, "getKernelRuntimeRun")
			.mockResolvedValue(settled);
		try {
			const result = await reconcileHomeRunRowsFromChildStatus(
				{ db: {} } as BaseContext,
				{
					rows: [row],
					childRunStatuses: new Map([
						[childRunStatusKey("worker", "child"), makeChildSummary()],
					]),
				},
			);
			expect(transition).toHaveBeenCalledWith(
				{},
				expect.objectContaining({
					fromStatus: "running",
					expectedUpdatedAt: NOW,
				}),
			);
			expect(result).toEqual([settled]);
		} finally {
			transition.mockRestore();
			read.mockRestore();
		}
	});

	it.each([
		{
			name: "terminal output-message stamp",
			overrides: { status: "completed", completedAt: NOW },
			patch: { outputMessageId: asyncCompletionAssistantMessageId("run-1") },
		},
		{
			name: "stale dispatch failure write",
			overrides: {
				startedAt: "2000-01-01T00:00:00.000Z",
				metadata: { staleDispatchObservedAt: "2000-01-01T00:02:00.000Z" },
			},
			patch: { status: "failed" },
		},
	])(
		"keeps the run set readable when the $name rejects",
		async ({ overrides, patch }) => {
			const row = makeRunRow({
				delegatedTediId: "worker",
				childRunId: "child",
				...overrides,
			});
			const otherRow = makeRunRow({ id: "run-2" });
			const update = vi
				.spyOn(runUpdates, "updateKernelRuntimeRunForOrg")
				.mockRejectedValue(new Error("D1 write unavailable"));
			const ledger = vi
				.spyOn(runReads, "hasUnacceptedChatDispatch")
				.mockResolvedValue(false);
			try {
				const result = await reconcileHomeRunRowsFromChildStatus(
					{ db: {} } as BaseContext,
					{
						rows: [row, otherRow],
						childRunStatuses: new Map(),
						repairTerminal: true,
					},
				);
				expect(update).toHaveBeenCalledWith(
					{},
					expect.objectContaining({
						id: row.id,
						patch: expect.objectContaining(patch),
					}),
				);
				expect(result[0]).toBe(row);
				expect(result[0]?.outputMessageId).toBeNull();
				expect(result[1]).toBe(otherRow);
			} finally {
				update.mockRestore();
				ledger.mockRestore();
			}
		},
	);

	it("reads a persisted marker-only 'partial' as failed with the runtime's stop reason", () => {
		// Older rows persisted `partial` for a stop that left only the runtime's
		// early-stop notice behind. Nothing was produced: that is a failed run.
		const marker =
			"[Turn stopped early: per-turn provider-call ceiling reached (10/10 steps). Partial results above; remaining work was not attempted.]";
		const run = normalizeHomeRunRecord(
			makeRunRow({
				status: "completed",
				delegatedTediId: "tedi-cto",
				childRunId: "child-legacy-ceiling",
				preview: marker,
				completedAt: "2026-07-01T01:00:00.000Z",
				progressValue: 25,
				progressLabel: "Complete",
				metadata: {
					childRunPreview: marker,
					childRunStatus: "partial",
					childRunStopReason: "step_ceiling",
				},
			}),
		);
		expect(run).toMatchObject({
			status: "failed",
			metadata: {
				childRunPreview: marker,
				childRunStatus: "failed",
				childRunStopReason: "step_ceiling",
				childRunStopDetail:
					"Stopped after 10 steps: per-turn provider-call ceiling reached",
				delegationStatus: "failed",
			},
		});
		expect(run.progress).toEqual({
			current: 100,
			total: 100,
			label: "Failed",
			detail: "Stopped after 10 steps: per-turn provider-call ceiling reached",
		});
	});

	it("keeps a stop with a real text report as partial and says why in the progress detail", () => {
		const content =
			"Two of five checks passed.\n\n[Turn stopped early: per-turn provider-call ceiling reached (10/10 steps). Partial results above; remaining work was not attempted.]";
		const run = normalizeHomeRunRecord(
			makeRunRow({
				status: "completed",
				delegatedTediId: "tedi-cto",
				childRunId: "child-partial",
				preview: content,
				completedAt: "2026-07-01T01:00:00.000Z",
				metadata: {
					childRunPreview: content,
					childRunStatus: "partial",
					childRunStopReason: "step_ceiling",
				},
			}),
		);
		expect(run.status).toBe("failed");
		expect(run.metadata?.childRunStatus).toBe("partial");
		expect(run.metadata?.delegationStatus).toBe("partial");
		expect(run.progress).toEqual({
			current: 100,
			total: 100,
			label: "Partial",
			detail:
				"Partial result — Stopped after 10 steps: per-turn provider-call ceiling reached; continuation required",
		});
	});

	it("does not reclassify cached terminal history from ordinary limit prose", () => {
		const preview =
			"The documented provider limit was checked; work is complete.";
		const run = normalizeHomeRunRecord(
			makeRunRow({
				status: "completed",
				delegatedTediId: "tedi-cto",
				childRunId: "child-normal-completion",
				preview,
				metadata: { childRunPreview: preview },
			}),
		);
		expect(run.status).toBe("completed");
		expect(run.metadata?.childRunStatus).toBe("completed");
		expect(run.metadata?.childRunStopReason).toBeUndefined();
	});

	it("preserves a structured workflow inspection on normalized run metadata", () => {
		const childKey = childRunStatusKey("tedi-cto", "child-workflow");
		const kernelWorkflowInspect = {
			status: "completed",
			workflowRunId: "workflow-run-1",
			workflowSlug: "kernel-goal-loop",
			workflowTediId: "tedi-cto",
		};
		const run = normalizeHomeRunRecord(
			makeRunRow({
				delegatedTediId: "tedi-cto",
				childRunId: "child-workflow",
			}),
			new Map([
				[
					childKey,
					makeChildSummary({
						childRunStatus: "completed",
						kernelWorkflowInspect,
					}),
				],
			]),
		);
		expect(run.metadata?.kernelWorkflowInspect).toEqual(kernelWorkflowInspect);
	});

	it("keeps the explicit durable result preview over stale child chatter", () => {
		const childKey = childRunStatusKey("tedi-cto", "child-durable");
		const run = normalizeHomeRunRecord(
			makeRunRow({
				status: "completed",
				delegatedTediId: "tedi-cto",
				childRunId: "child-durable",
				preview:
					"Completed workspace.write_file in durable execution exec-durable.",
				metadata: {
					durableCodeResult: {
						executionId: "exec-durable",
						status: "completed",
					},
				},
			}),
			new Map([
				[
					childKey,
					makeChildSummary({
						childRunStatus: "completed",
						childRunPreview: "search_tools(work item comment)",
					}),
				],
			]),
		);
		expect(run.metadata?.childRunPreview).toBe(
			"Completed workspace.write_file in durable execution exec-durable.",
		);
	});
});

describe("reconcileHomePlanWithChildStatuses", () => {
	it("advances an assignment to terminal and recomputes plan status", () => {
		const childKey = childRunStatusKey("tedi-cto", "child-1");
		const plan = makePlan({
			status: "dispatching",
			assignments: [
				makeAssignment({
					id: "a1",
					ownerTediId: "tedi-cto",
					childRunId: "child-1",
					status: "queued",
				}),
			],
		});
		const result = reconcileHomePlanWithChildStatuses(
			plan,
			new Map([
				[
					childKey,
					makeChildSummary({
						childRunStatus: "completed",
						childRunPreview: "all done",
						childRunLatestEventAt: "2026-07-01T02:00:00.000Z",
						childRunTerminalAt: "2026-07-01T02:00:00.000Z",
						childRunEventCount: 5,
					}),
				],
			]),
		);
		expect(result.changed).toBe(true);
		expect(result.plan.assignments[0].status).toBe("completed");
		// Single completed assignment → whole plan reads completed.
		expect(result.plan.status).toBe("completed");
		expect(result.eventCount).toBe(5);
		expect(result.preview).toBe("all done");
		expect(result.terminalAssignments).toHaveLength(1);
		expect(result.terminalAssignments[0].status).toBe("completed");
		expect(result.terminalAssignments[0].previousStatus).toBe("queued");
		expect(result.terminalAt).toBe("2026-07-01T02:00:00.000Z");
	});

	it("carries the child preview into a failed assignment's error", () => {
		const childKey = childRunStatusKey("tedi-cto", "child-1");
		const plan = makePlan({
			status: "dispatching",
			assignments: [
				makeAssignment({
					id: "a1",
					ownerTediId: "tedi-cto",
					childRunId: "child-1",
					status: "running",
				}),
			],
		});
		const result = reconcileHomePlanWithChildStatuses(
			plan,
			new Map([
				[
					childKey,
					makeChildSummary({
						childRunStatus: "failed",
						childRunPreview: "boom",
					}),
				],
			]),
		);
		expect(result.changed).toBe(true);
		expect(result.plan.assignments[0].status).toBe("failed");
		expect(result.plan.assignments[0].error).toBe("boom");
		expect(result.plan.status).toBe("failed");
	});
});

describe("durable home event/message id formats", () => {
	// These id strings are durable D1 keys and idempotency anchors. The
	// helper-produced ids MUST stay byte-identical to the historical inline
	// literal formats pinned below. Do not change either side independently.
	it("homeRuntimeEventId reproduces the inline literal shapes byte-for-byte", () => {
		// delegation completion (homeDelegationCompletionEventId)
		expect(
			homeRuntimeEventId({
				organizationId: "org-1",
				kind: "message.completed",
				conversationId: "home:main",
				runId: "run-1",
				suffix: "delegation-completion",
			}),
		).toBe(
			"home:org-1:event:message.completed:home:main:run-1:delegation-completion",
		);
		// plan-assignment completion (assignment id + tag carried in suffix)
		expect(
			homeRuntimeEventId({
				organizationId: "org-1",
				kind: "message.completed",
				conversationId: "home:main",
				runId: "run-1",
				suffix: "assignment-1:plan-assignment-completion",
			}),
		).toBe(
			"home:org-1:event:message.completed:home:main:run-1:assignment-1:plan-assignment-completion",
		);
		// delegated dispatch failure — run.failed event
		expect(
			homeRuntimeEventId({
				organizationId: "org-1",
				kind: "run.failed",
				conversationId: "home:main",
				runId: "run-1",
				suffix: "delegation-dispatch",
			}),
		).toBe("home:org-1:event:run.failed:home:main:run-1:delegation-dispatch");
		// delegated dispatch failure — completion message event
		expect(
			homeRuntimeEventId({
				organizationId: "org-1",
				kind: "message.completed",
				conversationId: "home:main",
				runId: "run-1",
				suffix: "delegation-dispatch-failed",
			}),
		).toBe(
			"home:org-1:event:message.completed:home:main:run-1:delegation-dispatch-failed",
		);
	});

	it("asyncCompletionAssistantMessageId reproduces the inline literal format", () => {
		expect(asyncCompletionAssistantMessageId("run-1")).toBe(
			"run-1:async-completion:assistant",
		);
	});
});

describe("homeDelegationCompletionContent — verdicts never enter the body", () => {
	// Proof verdicts ride as metadata. Useful text survives interrupted turns;
	// runtime diagnostics do not become the user's answer.
	it("relays the child's final message verbatim on completion", () => {
		expect(
			homeDelegationCompletionContent({
				preview: "some evidence",
				finalMessage: "All set.",
				status: "completed",
			}),
		).toBe("All set.");
	});

	it("retains evidence when there is no final message or synthesis", () => {
		expect(
			homeDelegationCompletionContent({
				preview: "some evidence",
				status: "completed",
			}),
		).toContain("some evidence");
	});

	it("a blocked child never relays its report: the person reads what is missing and what to do", () => {
		const reply = homeDelegationCompletionContent({
			preview:
				"Blocked (missing_repository): no repository is connected for this worker yet.",
			finalMessage:
				"Blocked (missing_repository): no repository is connected for this worker yet.\n\n[technical-report]\nopen_computer → repository_not_configured\n[/technical-report]",
			status: "failed",
			stop: {
				outcome: "failed",
				detail: "no repository is connected for this worker yet.",
				blocker: {
					kind: "missing_repository",
					detail: "No repository is connected for this worker yet.",
					source: "declared",
				},
			},
		});
		expect(reply).toContain("no repository is connected");
		expect(reply).not.toMatch(
			/technical-report|open_computer|repository_not_configured/,
		);
	});

	it("a stop with a text report relays the report as a partial result", () => {
		const content =
			"Two of five checks passed.\n\n[Turn stopped early: per-turn provider-call ceiling reached (10/10 steps). Partial results above; remaining work was not attempted.]";
		const reply = homeDelegationCompletionContent({
			preview: content,
			finalMessage: content,
			status: "failed",
			stop: {
				outcome: "partial",
				detail:
					"Stopped after 10 steps: per-turn provider-call ceiling reached",
			},
		});
		expect(reply).toContain("Two of five checks passed.");
		expect(reply).not.toMatch(/provider-call ceiling|10\/10 steps/);
	});

	it("preserves the residency gate's assurance that no model request was sent", () => {
		expect(
			homeDelegationCompletionContent({
				preview: null,
				status: "failed",
				finalMessage:
					"The organization's data residency setting could not be verified. No model request was sent. Retry when the setting is available.",
			}),
		).toContain("no model request was sent");
	});

	it("keeps provider and runtime text out of a failed reply", () => {
		const notice = (reason: string) =>
			homeDelegationCompletionContent({
				preview: null,
				status: "failed",
				finalMessage: `This turn ended without a reply — it failed after being accepted, so nothing was produced. Reason: ${reason}`,
			});
		expect(
			notice("Model turn failed: Provider stream idle timeout after 120000ms"),
		).not.toMatch(/Provider stream idle timeout|120000ms/);
		expect(
			notice(
				"workflow errored before terminal: TypeError: x is not a function",
			),
		).not.toMatch(/workflow errored|TypeError/);
	});

	it("strips raw reasons from stored failure replies and preserves normal answers", () => {
		expect(
			plainDelegationFailureContent(
				"I couldn't finish this request. The worker's turn failed before it produced anything: Model turn failed: Provider stream idle timeout after 120000ms. Please try again.",
			),
		).not.toMatch(/Provider stream idle timeout|120000ms/);
		expect(
			plainDelegationFailureContent(
				"I couldn't finish this request.\n\nThis turn ended without a reply — it failed after being accepted, so nothing was produced. Reason: Model turn failed: 502 Bad Gateway",
			),
		).not.toContain("502 Bad Gateway");
		const answer = "I couldn't finish this request.\n\nTwo checks failed.";
		expect(plainDelegationFailureContent(answer)).toBe(answer);
	});

	it("names a preflight problem without its gateway text, new and stored", () => {
		const newReply = homeDelegationCompletionContent({
			preview: null,
			status: "failed",
			finalMessage:
				'This turn ended without a reply. Reason: Delegation preflight failed: the tedi\'s tool connection could not be read (MCP tool error: Execution error: Callable "tedix.work_item_get" is not exposed in the current gateway catalog. Nearest namespaces: example_mcp_tedix); return to Home and retry',
		});
		const storedReply = plainDelegationFailureContent(
			"I couldn't finish this request. The hand-off could not start: the tedi's tool connection could not be read (MCP tool error: Execution error: Callable \"tedix.work_item_get\" is not exposed in the current gateway catalog. Nearest namespaces: example_mcp_tedix, cloudflare_tedix, descope_tedix, docs_tedix, find_it_ted). Ask Home to retry with a worker that has access to the required source or tool.",
		);
		expect(newReply).toContain("tool connection");
		expect(newReply).not.toMatch(/tedix\.work_item_get|example_mcp_tedix/);
		expect(storedReply).toBe(newReply);
		expect(
			homeDelegationCompletionContent({
				preview: null,
				status: "failed",
				finalMessage:
					"This turn ended without a reply. Reason: Delegation preflight failed: tedix.work_item_get is unavailable or unauthorized; missing scopes: mcp:work.read. No scopes were added; return to Home",
			}),
		).not.toMatch(/tedix\.work_item_get|mcp:work\.read/);
	});

	it("keeps dispatch and orphan-sweep reasons out of a failed reply, new and stored", () => {
		const swept =
			"Delegated child dispatch failed: Runtime dropped before emitting a terminal event. Auto-failed by orphan sweep.";
		const reply = homeDelegationCompletionContent({
			preview: swept,
			status: "failed",
		});
		expect(reply).not.toMatch(/terminal event|orphan sweep/);
		expect(
			plainDelegationFailureContent(
				`The delegated tedi reported that the assignment failed. Latest evidence: ${swept}`,
			),
		).toBe(reply);
		expect(
			homeDelegationCompletionContent({
				preview:
					"Delegated child dispatch failed: Delegated child dispatch timed out before the child runtime published events",
				status: "failed",
			}),
		).toContain("in case it is still running");
	});

	it("leaves a partial result alone even when its prose names a budget", () => {
		expect(
			homeDelegationCompletionContent({
				preview: null,
				status: "failed",
				finalMessage: "Checked the inference budget exhausted report.",
				stop: { outcome: "partial", detail: "ceiling" },
			}),
		).toContain("Checked the inference budget exhausted report.");
	});
});

describe("homeDelegationProofMetadata", () => {
	const base = {
		workItemDisposition: "accepted" as const,
		retryable: true,
		hasProof: false,
		evidenceState: "missing" as const,
	};

	it("completed_without_proof → unverified chip with the disclosure note", () => {
		expect(
			homeDelegationProofMetadata(
				{
					...base,
					outcome: "failed",
					failureReason: "completed_without_proof",
				},
				"completed",
			),
		).toEqual({
			verdict: "unverified",
			reason: "completed_without_proof",
			note: expect.stringContaining("No durable execution evidence"),
		});
	});

	it("reported success never turns references into a verified chip", () => {
		expect(
			homeDelegationProofMetadata(
				{
					...base,
					outcome: "succeeded",
					workItemDisposition: "completed",
					failureReason: null,
					hasProof: true,
					evidenceState: "verified" as never,
				},
				"completed",
			),
		).toBeNull();
		expect(
			homeDelegationProofMetadata(
				{
					...base,
					outcome: "succeeded",
					workItemDisposition: "completed",
					failureReason: null,
				},
				"completed",
			),
		).toBeNull();
	});

	it("no chip for a failed/canceled child (the body already states the outcome) or a missing disposition", () => {
		expect(
			homeDelegationProofMetadata(
				{
					...base,
					outcome: "failed",
					failureReason: "completed_without_proof",
				},
				"failed",
			),
		).toBeNull();
		expect(homeDelegationProofMetadata(null, "completed")).toBeNull();
	});
});

describe("homeDelegationVerdictMetadata — output-contract task mode", () => {
	const schema = { type: "object", required: ["status"] };

	it("accepts a valid whole-message JSON output without adding a verdict", () => {
		expect(
			homeDelegationVerdictMetadata({
				status: "completed",
				outputSchema: schema,
				validatedContent: '{"status":"ok"}',
			}),
		).toEqual({});
	});

	it("checks nested output against the last JSON block and reports each invalid field", () => {
		const verdict = homeDelegationVerdictMetadata({
			status: "completed",
			outputSchema: {
				type: "object",
				required: ["results", "total"],
				properties: {
					results: {
						type: "array",
						items: {
							type: "object",
							properties: {
								status: { enum: ["ready"] },
								count: { type: ["integer", "null"] },
							},
						},
					},
				},
			},
			validatedContent: [
				'```json\n{"results": [], "total": 0}\n```',
				'```json\n{"results": [{"status": "unknown", "count": 1.5}]}\n```',
			].join("\n"),
		});
		expect(verdict.outputContract).toMatchObject({
			met: false,
			errors: [
				expect.stringContaining("root.total:"),
				expect.stringContaining("root.results[0].status:"),
				expect.stringContaining("root.results[0].count:"),
			],
		});
	});

	it("outputContract verdict on validation failure, body untouched", () => {
		const rawAnswer = "All set, though no structured output here.";
		const verdict = homeDelegationVerdictMetadata({
			status: "completed",
			outputSchema: schema,
			validatedContent: rawAnswer,
		});
		expect(verdict.outputContract).toMatchObject({ met: false });
		expect(verdict.outputContract?.errors.join("; ")).toContain(
			"no JSON object found in the final message matching the required output schema",
		);
		expect(
			homeDelegationCompletionContent({
				preview: null,
				finalMessage: rawAnswer,
				status: "completed",
			}),
		).toBe(rawAnswer);
	});

	it("does not validate a failed child's message", () => {
		expect(
			homeDelegationVerdictMetadata({
				status: "failed",
				outputSchema: schema,
				validatedContent: "It did not work.",
			}),
		).toEqual({});
	});

	it("composes proof + output-contract verdicts side by side", () => {
		const verdict = homeDelegationVerdictMetadata({
			status: "completed",
			outputSchema: schema,
			validatedContent: "Finished, no structured output.",
			disposition: {
				outcome: "failed",
				workItemDisposition: "accepted",
				failureReason: "completed_without_proof",
				retryable: true,
				hasProof: false,
				evidenceState: "missing",
			},
		});
		expect(verdict.delegationProof).toMatchObject({ verdict: "unverified" });
		expect(verdict.outputContract).toMatchObject({ met: false });
	});
});
