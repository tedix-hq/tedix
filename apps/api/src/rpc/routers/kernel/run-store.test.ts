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
import { reconcileHomePlanRunRowFromChildStatus } from "./run-store-plan";
import * as planCompletion from "./run-store-plan-assignment-completion";
import { reconcileHomePlanWithChildStatuses } from "./run-store-plan-assignments";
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
const TERMINAL_AT = "2026-07-01T01:00:00.000Z";
const CHILD_LINK = { delegatedTediId: "tedi-cto", childRunId: "child-1" };
const STEP_LIMIT_NOTICE =
	"[Turn stopped early: per-turn provider-call ceiling reached (10/10 steps). Partial results above; remaining work was not attempted.]";
const PARTIAL_REPORT = "Two of five checks passed.";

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

function childSummaries(summary: Record<string, unknown>) {
	return new Map([
		[
			childRunStatusKey(CHILD_LINK.delegatedTediId, CHILD_LINK.childRunId),
			summary,
		],
	]);
}

function makePlan(status: HomePlanAssignment["status"]): HomePlan {
	const assignment: HomePlanAssignment = {
		id: "assignment-1",
		ownerTediId: CHILD_LINK.delegatedTediId,
		childRunId: CHILD_LINK.childRunId,
		ownerLabel: "CTO",
		routeKind: "agent",
		objective: "ship the thing",
		expectedEvidence: [],
		risk: "low",
		confidence: 0.9,
		requiresApproval: true,
		required: true,
		status,
	};
	return {
		id: "plan-1",
		status: "dispatching",
		summary: "a plan",
		source: "kernelRuntime.plan.v0",
		createdAt: NOW,
		assignments: [assignment],
		attentionRoutes: [],
		dependencies: [],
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
		expect(run.progress).toMatchObject({
			label: "Interrupted",
			detail: "This reply was interrupted. Try again to continue.",
		});
		expect(run.metadata?.progressDiagnostic).toEqual({
			label: "Crashed",
			detail: diagnostic,
		});
	});

	it("uses fresh child evidence without treating a declared task failure as a runtime failure", () => {
		const kernelWorkflowInspect = {
			status: "completed",
			workflowRunId: "workflow-run-1",
			workflowSlug: "kernel-goal-loop",
			workflowTediId: CHILD_LINK.delegatedTediId,
		};
		const run = normalizeHomeRunRecord(
			makeRunRow({
				...CHILD_LINK,
				preview: "stale row preview",
			}),
			childSummaries({
				childRunStatus: "completed",
				childTaskOutcome: "failed",
				childRunPreview: "I did not publish.",
				childRunTerminalAt: TERMINAL_AT,
				childRunLatestEventAt: TERMINAL_AT,
				kernelWorkflowInspect,
			}),
		);
		expect(run).toMatchObject({
			status: "completed",
			completedAt: TERMINAL_AT,
			updatedAt: TERMINAL_AT,
			metadata: {
				childTaskOutcome: "failed",
				childRunPreview: "I did not publish.",
				kernelWorkflowInspect,
			},
		});
	});

	it("keeps parent cancellation authoritative when a child completes late", () => {
		const lateAt = "2026-07-01T02:00:00.000Z";
		const preview = "Home run canceled by operator: stop";
		const run = normalizeHomeRunRecord(
			makeRunRow({
				...CHILD_LINK,
				status: "canceled",
				preview,
				completedAt: TERMINAL_AT,
				updatedAt: TERMINAL_AT,
				progressLabel: "Stopped",
			}),
			childSummaries({
				childRunStatus: "completed",
				childRunPreview: "child output",
				childRunLatestEventAt: lateAt,
				childRunTerminalAt: lateAt,
			}),
		);
		expect(run).toMatchObject({
			status: "canceled",
			completedAt: TERMINAL_AT,
			updatedAt: TERMINAL_AT,
			progress: { label: "Stopped" },
			metadata: {
				childRunPreview: preview,
				childRunStatus: "completed",
				delegationStatus: "canceled",
			},
		});
	});

	it.each(["canceled", "failed", "completed"] as const)(
		"preserves a %s parent over cached child progress",
		(status) => {
			const row = makeRunRow({
				...CHILD_LINK,
				status,
				preview: "The delegated run ended",
				completedAt: TERMINAL_AT,
				updatedAt: TERMINAL_AT,
				progressValue: 100,
				progressLabel: "Settled",
				metadata: {
					childRunStatus: "running",
					kernelReconciliation: {
						action: "propagate_child_failure",
						at: TERMINAL_AT,
					},
				},
			});
			expect(normalizeHomeRunRecord(row)).toMatchObject({
				status,
				completedAt: TERMINAL_AT,
				updatedAt: TERMINAL_AT,
				progress: { current: 100, label: "Settled" },
			});
		},
	);
});

describe("reconcileHomeRunRowsFromChildStatus", () => {
	it("does not overwrite a terminal parent when an older reconciliation loses its compare-and-set", async () => {
		const row = makeRunRow(CHILD_LINK);
		const settled = { ...row, status: "failed", completedAt: TERMINAL_AT };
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
					childRunStatuses: childSummaries({
						childRunStatus: "running",
						childRunPreview: "In progress",
					}),
				},
			);
			expect(transition).toHaveBeenCalledWith(
				{},
				expect.objectContaining({
					fromStatus: "running",
					expectedUpdatedAt: NOW,
				}),
			);
			expect(read).toHaveBeenCalledWith(
				{},
				{ id: row.id, organizationId: row.organizationId },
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
				...CHILD_LINK,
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
				expect(result).toEqual([row, otherRow]);
				expect(result[0]).not.toMatchObject(patch);
			} finally {
				update.mockRestore();
				ledger.mockRestore();
			}
		},
	);
});

describe("normalizeHomeRunRecord for persisted delegations", () => {
	it.each([
		{
			name: "failed when only the stop notice remains",
			preview: STEP_LIMIT_NOTICE,
			outcome: "failed",
			label: "Failed",
		},
		{
			name: "partial when a report survives the stop",
			preview: `${PARTIAL_REPORT}\n\n${STEP_LIMIT_NOTICE}`,
			outcome: "partial",
			label: "Partial",
		},
	])("reads a legacy partial as $name", ({ preview, outcome, label }) => {
		const run = normalizeHomeRunRecord(
			makeRunRow({
				...CHILD_LINK,
				status: "completed",
				preview,
				completedAt: TERMINAL_AT,
				metadata: {
					childRunPreview: preview,
					childRunStatus: "partial",
					childRunStopReason: "step_ceiling",
				},
			}),
		);
		expect(run).toMatchObject({
			status: "failed",
			metadata: { childRunStatus: outcome, delegationStatus: outcome },
			progress: {
				label,
				detail: expect.stringContaining("Stopped after 10 steps"),
			},
		});
	});

	it("does not reclassify cached terminal history from ordinary limit prose", () => {
		const preview =
			"The documented provider limit was checked; work is complete.";
		const run = normalizeHomeRunRecord(
			makeRunRow({
				...CHILD_LINK,
				status: "completed",
				preview,
				metadata: { childRunPreview: preview },
			}),
		);
		expect(run.status).toBe("completed");
		expect(run.metadata?.childRunStopReason).toBeUndefined();
	});

	it("keeps the explicit durable result preview over stale child chatter", () => {
		const preview =
			"Completed workspace.write_file in durable execution exec-durable.";
		const run = normalizeHomeRunRecord(
			makeRunRow({
				...CHILD_LINK,
				status: "completed",
				preview,
				metadata: {
					durableCodeResult: {
						executionId: "exec-durable",
						status: "completed",
					},
				},
			}),
			childSummaries({
				childRunStatus: "completed",
				childRunPreview: "search_tools(work item comment)",
			}),
		);
		expect(run.metadata?.childRunPreview).toBe(preview);
	});
});

describe("reconcileHomePlanWithChildStatuses", () => {
	it("advances an assignment to terminal and recomputes plan status", () => {
		const result = reconcileHomePlanWithChildStatuses(
			makePlan("queued"),
			childSummaries({
				childRunStatus: "completed",
				childRunPreview: "all done",
				childRunLatestEventAt: TERMINAL_AT,
				childRunTerminalAt: TERMINAL_AT,
				childRunEventCount: 5,
			}),
		);
		expect(result).toMatchObject({
			changed: true,
			plan: { status: "completed", assignments: [{ status: "completed" }] },
			eventCount: 5,
			preview: "all done",
			terminalAssignments: [{ status: "completed", previousStatus: "queued" }],
			terminalAt: TERMINAL_AT,
		});
	});

	it("carries the child preview into a failed assignment's error", () => {
		const result = reconcileHomePlanWithChildStatuses(
			makePlan("running"),
			childSummaries({ childRunStatus: "failed", childRunPreview: "boom" }),
		);
		expect(result.plan).toMatchObject({
			status: "failed",
			assignments: [{ status: "failed", error: "boom" }],
		});
	});
});

describe("reconcileHomePlanRunRowFromChildStatus", () => {
	it("retries a failed assignment completion on the next reconcile before persisting the terminal plan", async () => {
		const plan = makePlan("running");
		const row = makeRunRow({ metadata: { homePlan: plan } });
		const childRunStatuses = childSummaries({
			childRunStatus: "completed",
			childRunTerminalAt: TERMINAL_AT,
		});
		const completion = vi
			.spyOn(planCompletion, "recordHomePlanAssignmentCompletion")
			.mockRejectedValueOnce(new Error("settlement write failed"))
			.mockResolvedValue(undefined);
		const update = vi
			.spyOn(runUpdates, "updateKernelRuntimeRunForOrg")
			.mockResolvedValue(undefined as never);
		const context = { db: {} } as BaseContext;
		try {
			await expect(
				reconcileHomePlanRunRowFromChildStatus(context, {
					childRunStatuses,
					plan,
					row,
				}),
			).rejects.toThrow("settlement write failed");
			expect(update).not.toHaveBeenCalled();

			// The stored plan still has the assignment running, so the next
			// reconcile sees the change again and re-runs the completion.
			await reconcileHomePlanRunRowFromChildStatus(context, {
				childRunStatuses,
				plan,
				row,
			});
			expect(completion).toHaveBeenCalledTimes(2);
			expect(completion).toHaveBeenLastCalledWith(
				context,
				expect.objectContaining({
					assignment: expect.objectContaining({ status: "completed" }),
				}),
			);
			expect(update).toHaveBeenCalledTimes(1);
			expect(update.mock.invocationCallOrder[0]).toBeGreaterThan(
				completion.mock.invocationCallOrder[1] ?? Infinity,
			);
		} finally {
			completion.mockRestore();
			update.mockRestore();
		}
	});
});

describe("durable home event/message id formats", () => {
	it("keeps the persisted event key for plan assignment completions", () => {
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
	});

	it("keeps the persisted message key for async completions", () => {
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
		const content = `${PARTIAL_REPORT}\n\n${STEP_LIMIT_NOTICE}`;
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
		expect(reply).toContain(PARTIAL_REPORT);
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

	it("keeps runtime errors out of a failed reply", () => {
		expect(
			homeDelegationCompletionContent({
				preview: null,
				status: "failed",
				finalMessage:
					"This turn ended without a reply. Reason: workflow errored before terminal: TypeError: x is not a function",
			}),
		).not.toMatch(/workflow errored|TypeError/);
	});

	it.each([
		[
			"monthly_credit_limit_reached",
			"enough Tedix credits left",
			"add credits",
		],
		[
			"member_monthly_credit_cap_reached",
			"member's monthly cap",
			"raise the cap",
		],
	])(
		"explains a failed task's %s without urging an immediate retry",
		(code, reason, recovery) => {
			const reply = homeDelegationCompletionContent({
				status: "failed",
				preview: `Inference blocked by billing policy: ${code} — Only 18 credits are left, and this needs at least 24. Trial credits do not renew.`,
				finalMessage: "The monthly Tedix credit limit was reached. Try again.",
			});
			expect(reply).toContain(reason);
			expect(reply).toContain(recovery);
			expect(reply).not.toMatch(/18|24|monthly Tedix credit limit|Try again/);
		},
	);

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
	it("reported success never turns references into a verified chip", () => {
		expect(
			homeDelegationProofMetadata(
				{
					outcome: "succeeded",
					workItemDisposition: "completed",
					failureReason: null,
					retryable: false,
					hasProof: true,
					evidenceState: "missing",
				},
				"completed",
			),
		).toBeNull();
	});

	it("omits the proof chip when the child already reports a runtime failure", () => {
		expect(
			homeDelegationProofMetadata(
				{
					outcome: "failed",
					workItemDisposition: "accepted",
					failureReason: "completed_without_proof",
					retryable: true,
					hasProof: false,
					evidenceState: "missing",
				},
				"failed",
			),
		).toBeNull();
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

	it("does not validate a failed child's message", () => {
		expect(
			homeDelegationVerdictMetadata({
				status: "failed",
				outputSchema: schema,
				validatedContent: "It did not work.",
			}),
		).toEqual({});
	});

	it("reports missing proof and missing structured output together", () => {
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
		expect(verdict).toMatchObject({
			delegationProof: {
				verdict: "unverified",
				reason: "completed_without_proof",
				note: expect.stringContaining("No durable execution evidence"),
			},
			outputContract: {
				met: false,
				errors: [expect.stringContaining("no JSON object found")],
			},
		});
	});
});
