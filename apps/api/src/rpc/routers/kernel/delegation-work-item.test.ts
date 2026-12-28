import type { kernelRuntimeRuns } from "@tedix/db/schema";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import type { ChildRunLiveness } from "./child-run-liveness";
import {
	autoDispatchDeferredAssignment,
	KERNEL_DELEGATE_ENQUEUE_BUDGET_MS,
} from "./delegation-enqueue";
import { createDelegationWorkItem } from "./delegation-work-item";
import { resolveDelegationWorkItemId } from "./delegation-work-item-link";
import { delegationTerminalCommentId } from "./delegation-disposal";
import { classifyDelegationFailureRecovery } from "./delegation-disposition";
import {
	delegationCompletionProofBody,
	extractDelegationProofRefs,
} from "./delegation-proof";
import {
	delegationWorkItemHeartbeatBody,
	delegationWorkItemHeartbeatCommentId,
	recordDelegationWorkItemHeartbeat,
} from "./delegation-heartbeat";
import {
	directDelegationDispatchContent,
	isStaleDelegationDispatchRow,
	KERNEL_DELEGATE_FIRST_EVENT_TIMEOUT_MS,
	KERNEL_WORKSTATION_DISPATCH_TIMEOUT_MS,
} from "./delegation-dispatch-staleness";

type RunRow = typeof kernelRuntimeRuns.$inferSelect;

function makeRunRow(overrides: Partial<RunRow> = {}): RunRow {
	const now = new Date().toISOString();
	return {
		id: "run-1",
		organizationId: "org-1",
		conversationId: "home:main",
		status: "running",
		delegatedTediId: "tedi-cto",
		childRunId: "child-1",
		startedAt: now,
		updatedAt: now,
		createdAt: now,
		metadata: {},
		runtimeMetadata: {},
		...overrides,
	} as unknown as RunRow;
}

function isStaleAfter(ageMs: number, overrides: Partial<RunRow> = {}) {
	return isStaleDelegationDispatchRow(
		makeRunRow({
			startedAt: new Date(Date.now() - ageMs).toISOString(),
			...overrides,
		}),
	);
}

function throwingContext(): BaseContext {
	const db = new Proxy(
		{},
		{
			get() {
				throw new Error("db unavailable");
			},
		},
	);
	return { db } as unknown as BaseContext;
}

describe("isStaleDelegationDispatchRow", () => {
	it("is false for terminal rows and rows without a delegated tedi or child run", () => {
		expect(isStaleAfter(600_000, { status: "completed" })).toBe(false);
		expect(isStaleAfter(600_000, { delegatedTediId: null })).toBe(false);
		expect(isStaleAfter(600_000, { childRunId: null })).toBe(false);
	});

	it("is false for a fresh isolate dispatch and true once past the first-event window", () => {
		expect(isStaleAfter(10_000)).toBe(false);
		expect(isStaleAfter(120_000)).toBe(true);
	});

	it("leaves a child alone while its own start watchdog may still repair it", () => {
		// The child runtime's start watchdog first looks at 60s
		// (apps/tedi-runtime/src/workflow-start-watchdog.ts). A parent window
		// inside that would seal a run the child is still recovering, which is
		// what the old shared 45s constant did.
		expect(KERNEL_DELEGATE_FIRST_EVENT_TIMEOUT_MS).toBeGreaterThan(60_000);
		expect(isStaleAfter(61_000)).toBe(false);
	});

	it("keeps the enqueue budget well inside the first-event window", () => {
		// Two clocks, two constants: the enqueue budget bounds the apps/api ->
		// child accept leg, the first-event window bounds the child's silence.
		// Collapsing them measured the child's first row against the operator's
		// request time.
		expect(KERNEL_DELEGATE_ENQUEUE_BUDGET_MS).toBeLessThan(
			KERNEL_DELEGATE_FIRST_EVENT_TIMEOUT_MS,
		);
		expect(KERNEL_DELEGATE_FIRST_EVENT_TIMEOUT_MS).toBeLessThan(
			KERNEL_WORKSTATION_DISPATCH_TIMEOUT_MS,
		);
	});

	it("gives workstation dispatches the wider 180s window", () => {
		const workstation = {
			runtimeMetadata: { dispatch: "workstation-dispatched" },
		};
		expect(isStaleAfter(60_000, workstation)).toBe(false);
		expect(isStaleAfter(200_000, workstation)).toBe(true);
	});
});

describe("delegationTerminalCommentId", () => {
	it("gives each delegation attempt its own terminal comment id", () => {
		// Attempt 0 keeps the historical id so existing rows still match...
		expect(delegationTerminalCommentId("wi-1", "failed")).toBe(
			"wi-1:terminal:failed",
		);
		expect(delegationTerminalCommentId("wi-1", "failed", 0)).toBe(
			"wi-1:terminal:failed",
		);
		// ...but a retried-then-refailed delegation must not collide with it,
		// or onConflictDoNothing silently drops the second real failure.
		expect(delegationTerminalCommentId("wi-1", "failed", 1)).toBe(
			"wi-1:terminal:failed:1",
		);
	});
});

describe("directDelegationDispatchContent", () => {
	it("adds the verification requirement when the delegation carries a verify command", () => {
		const verify = `tedix -w tedix work approval-list --input '{"limit":5}'`;
		const content = directDelegationDispatchContent({
			content: "fix the approval inbox read",
			delegateToTediId: "tedi-cto",
			homeRunId: "home-run-9",
			workItemId: "wi-42",
			verifyCommand: verify,
		});
		expect(content).toContain(
			`run this exact command in your own environment: ${verify}`,
		);
		expect(content).toContain("treated as partial by Home");
	});

	it("sends a person's message to the tedi they picked as written", () => {
		const written = "  can you look at Work abcdef01?\n";
		expect(
			directDelegationDispatchContent({
				content: written,
				delegateToTediId: "tedi-cto",
				homeRunId: "home-run-9",
				workItemId: "wi-42",
				pickedByPerson: true,
			}),
		).toBe(written);
	});
});

describe("delegation Work Item heartbeats", () => {
	it("buckets noisy child events into one Work Item pulse per minute", () => {
		expect(
			delegationWorkItemHeartbeatCommentId("wi-42", "2026-07-18T21:05:12.869Z"),
		).toBe("wi-42:heartbeat:2026-07-18T21:05:00.000Z");
		expect(
			delegationWorkItemHeartbeatCommentId("wi-42", "2026-07-18T21:05:59.999Z"),
		).toBe("wi-42:heartbeat:2026-07-18T21:05:00.000Z");
	});

	it("renders status only and never copies raw child previews into the board", () => {
		expect(
			delegationWorkItemHeartbeatBody({
				progress: { current: 48, label: "Running" },
			}),
		).toBe("Delegated tedi progress: Running.");
		expect(delegationWorkItemHeartbeatBody({ progress: null })).toBe(
			"Delegated tedi is making progress.",
		);
	});

	// Narrative heartbeats are reporting only; active execution owns authority.
	// A settled or replaced attempt rejects its stale fence, and that refusal
	// must never take down run progress reporting.
	it("does not renew execution authority or touch attempt storage", async () => {
		// The Work Item has an active Attempt for this child run, so a renewal
		// path would find something to update.
		const attempts = [
			{ id: "attempt-1", runId: "child-9", runtimeState: "running" },
		];
		let limitCall = 0;
		const selectChain = {
			from: () => selectChain,
			where: () => selectChain,
			orderBy: () => selectChain,
			limit: () =>
				Promise.resolve(
					limitCall++ === 0
						? []
						: limitCall === 2
							? [{ id: "wi-42" }]
							: attempts,
				),
			then: (resolve: (value: unknown[]) => unknown) =>
				Promise.resolve(attempts).then(resolve),
		};
		const inserted: unknown[] = [];
		const attemptWrites: unknown[] = [];
		const context = {
			db: {
				batch: (queries: PromiseLike<unknown>[]) => Promise.all(queries),
				select: () => selectChain,
				insert: () => ({
					values: (value: unknown) => {
						inserted.push(value);
						return {
							onConflictDoNothing: () => ({
								returning: () => Promise.resolve([{ id: "comment-1" }]),
							}),
						};
					},
				}),
				update: (table: unknown) => {
					attemptWrites.push(table);
					throw new Error("stale lease");
				},
				delete: (table: unknown) => {
					attemptWrites.push(table);
					throw new Error("stale lease");
				},
			},
		} as unknown as BaseContext;
		await expect(
			recordDelegationWorkItemHeartbeat(context, {
				childRunId: "child-9",
				createdAt: "2026-08-03T21:05:12.869Z",
				delegatedTediId: "tedi-cto",
				latestEventAt: "2026-08-03T21:05:12.869Z",
				latestEventKind: "tool",
				organizationId: "org-1",
				progress: null,
				workItemId: "wi-42",
			}),
		).resolves.toBeUndefined();
		expect(attemptWrites).toEqual([]);
		expect(inserted).toContainEqual(
			expect.objectContaining({
				id: "wi-42:heartbeat:2026-08-03T21:05:00.000Z",
			}),
		);
	});
});

describe("delegation completion proof comment", () => {
	it("references the child trace instead of copying a full transcript", () => {
		const body = delegationCompletionProofBody({
			childRunId: "child-123",
			proof: {
				hasProof: true,
				evidenceState: "verified",
				terminalExecutionSucceeded: false,
				repoCommitSha: null,
				prRef: null,
				artifactRefs: [],
				rationaleRef: null,
				transcript: `Raw result: ${"x".repeat(20_000)}`,
			},
		});
		expect(body).toBe(
			"Delegated tedi reported completion. Result references: child_run child-123. Exact output remains in the child-run trace.",
		);
	});
});

describe("extractDelegationProofRefs", () => {
	function liveness(overrides: Partial<ChildRunLiveness>): ChildRunLiveness {
		return {
			toolCallCount: 1,
			hasExecutionEvidence: false,
			hasTerminalExecutionEvidence: false,
			hasUnclassifiedToolCall: false,
			...overrides,
		};
	}
	const executed = liveness({ hasExecutionEvidence: true });

	// A discovery stall (tool calls, no execution evidence) is missing proof; an
	// unclassified tool call is a telemetry blind spot and reads as unknown.
	// Neither can auto-complete, even with a bookkeeping artifact attached.
	it.each([false, true])(
		"bookkeeping cannot override absent execution (unclassified=%s)",
		(hasUnclassifiedToolCall) => {
			const proof = extractDelegationProofRefs({
				metadata: {},
				transcript:
					"What would you like me to work on?\n[artifact:turn_summary/run.json]",
				liveness: liveness({ hasUnclassifiedToolCall }),
			});
			expect(proof.artifactRefs).toEqual([]);
			expect(proof.hasProof).toBe(false);
			expect(proof.evidenceState).toBe(
				hasUnclassifiedToolCall ? "unknown" : "missing",
			);
		},
	);

	it.each(["turn_summary", "turn_summary/run.json"])(
		"a bookkeeping-only transcript is not answer proof: %s",
		(label) => {
			expect(
				extractDelegationProofRefs({
					metadata: {},
					transcript: `[artifact:${label}]`,
				}),
			).toMatchObject({ hasProof: false, artifactRefs: [] });
		},
	);

	it.each([null, "   ", "EMPTY_ASSISTANT_MESSAGE"])(
		"has no proof for an empty transcript: %j",
		(transcript) => {
			expect(
				extractDelegationProofRefs({ metadata: undefined, transcript }),
			).toMatchObject({
				hasProof: false,
				repoCommitSha: null,
				prRef: null,
				artifactRefs: [],
			});
		},
	);

	it.each([
		[
			{ commitSha: "abc123", prUrl: "https://pr/1" },
			null,
			{ repoCommitSha: "abc123", prRef: "https://pr/1" },
		],
		[
			{ commit_sha: "def456", pullRequestUrl: "https://pr/2" },
			null,
			{ repoCommitSha: "def456", prRef: "https://pr/2" },
		],
		[
			{},
			"Outcome: succeeded\nrepo_commit 0123456789abcdef0123456789abcdef01234567",
			{ repoCommitSha: "0123456789abcdef0123456789abcdef01234567" },
		],
		[
			{},
			"Outcome: succeeded\nhttps://github.com/tedix-hq/tedix/pull/42",
			{ prRef: "https://github.com/tedix-hq/tedix/pull/42" },
		],
	])(
		"reads repo commit and PR refs from metadata aliases or the transcript (%j)",
		(metadata, transcript, expected) => {
			expect(
				extractDelegationProofRefs({ metadata, transcript }),
			).toMatchObject({ hasProof: true, ...expected });
		},
	);

	it.each([
		[
			"an explicit follow-up outcome",
			"Outcome: needs_follow_up — attempt admission conflicted. [tool:cto.work_item_comment]",
			null,
		],
		[
			"a Markdown partial-result heading",
			"**Partial result — fail closed. No repository or production mutation was performed.**\n\n[tool:workstation_status] provisioning failed",
			null,
		],
		[
			"a runtime budget early-stop",
			"[tool:tedix_mcp_code]\npartial discovery\n[Turn stopped early: daily inference token budget exhausted mid-turn (503077/500000 tokens for 2026-07-26, operator class). Partial results above; remaining work was not attempted.]",
			null,
		],
		[
			"a structured partial stop whose prose was truncated away",
			"[tool:tedix_mcp_code]\ninspectable output",
			"step_ceiling",
		],
	])(
		"does not treat %s and its tool trace as proof",
		(_label, transcript, stopReason) => {
			expect(
				extractDelegationProofRefs({
					metadata: {},
					transcript,
					stopReason,
					liveness: executed,
				}),
			).toMatchObject({ hasProof: false, evidenceState: "missing" });
		},
	);

	it("collects [artifact:...] refs from the transcript and counts prose as proof", () => {
		const proof = extractDelegationProofRefs({
			metadata: {},
			transcript: "did the work [artifact:report.md] and [artifact:diff.patch]",
		});
		expect(proof.artifactRefs).toEqual(["report.md", "diff.patch"]);
		expect(proof.hasProof).toBe(true);
	});

	it.each([
		[
			"tool calls with execution evidence",
			liveness({ toolCallCount: 3, hasExecutionEvidence: true }),
		],
		["an answer with zero tool calls", liveness({ toolCallCount: 0 })],
		["absent liveness (fail-soft read)", null],
	])("keeps the transcript as proof for %s", (_label, runLiveness) => {
		expect(
			extractDelegationProofRefs({
				metadata: {},
				transcript: "The CTO reports the pipeline is green.",
				liveness: runLiveness,
			}).hasProof,
		).toBe(true);
	});

	it.each([
		["UNKNOWN runtime evidence", { prRef: "https://github.test/pr/42" }, true],
		["a discovery stall", { commitSha: "abc123" }, false],
	])(
		"hard proof refs override %s",
		(_label, metadata, hasUnclassifiedToolCall) => {
			expect(
				extractDelegationProofRefs({
					metadata,
					transcript: "Completed 1 action: tedix_mcp_search_tools.",
					liveness: liveness({ hasUnclassifiedToolCall }),
				}),
			).toMatchObject({ hasProof: true, evidenceState: "verified" });
		},
	);
});

describe("resolveDelegationWorkItemId", () => {
	it("finds Work older than the newest items when the run has no saved id", async () => {
		const row = (id: string, sourceIntentId: string) => ({
			id,
			sourceIntentId,
			acceptanceContract: null,
		});
		const chain = {
			from: () => chain,
			where: () => chain,
			orderBy: () => chain,
			// Only the direct one-row read reaches the older item.
			limit: (count: number) =>
				Promise.resolve([
					count === 1
						? row("wi-by-child", "child-1")
						: row("wi-newer", "child-2"),
				]),
		};
		const context = {
			db: { select: () => chain },
		} as unknown as BaseContext;
		await expect(
			resolveDelegationWorkItemId(context, makeRunRow()),
		).resolves.toBe("wi-by-child");
	});
});

describe("createDelegationWorkItem", () => {
	it("fails closed when the work-item write throws", async () => {
		await expect(
			createDelegationWorkItem(throwingContext(), {
				assigneeTediId: "tedi-cto",
				childRunId: "child-1",
				content: "do the thing",
				conversationId: "home:main",
				createdAt: new Date().toISOString(),
				executionRequirement: {
					surface: "native",
					requiredCapabilities: [],
					fallbackSurface: null,
					prohibitedSurfaces: [],
					satisfiable: true,
					reason: "test",
				},
				homeRunId: "home-run-1",
				organizationId: "org-1",
			}),
		).rejects.toThrow("db unavailable");
	});
});

describe("autoDispatchDeferredAssignment", () => {
	const input = {
		blockerWorkItemId: "wi-blocker",
		createdAt: "2026-07-14T00:00:00.000Z",
		dependentWorkItemId: "wi-dependent",
		organizationId: "org-1",
		enqueue: () => {
			throw new Error("enqueue must not be called");
		},
	};

	/** select() chain whose limit() resolves each queued result in order. */
	function selectChain(results: unknown[][]) {
		let call = 0;
		const chain = {
			from: () => chain,
			where: () => chain,
			orderBy: () => chain,
			limit: () => Promise.resolve(results[call++] ?? []),
			then: (resolve: (value: unknown[]) => unknown) =>
				Promise.resolve(results[call++] ?? []).then(resolve),
		};
		return chain;
	}

	/** A deferred plan assignment whose spawned child run is `childRunId`. */
	function deferredAssignmentChain(childRunId: string | null) {
		return selectChain([
			[
				{
					metadata: {
						assignmentId: "a-1",
						homeRunId: "run-1",
						source: "kernelRuntime.approvePlanAssignments",
					},
				},
			],
			[
				{
					id: "run-1",
					conversationId: "conv-1",
					metadata: {
						homePlan: {
							id: "plan-1",
							assignments: [{ id: "a-1", status: "approved", childRunId }],
						},
					},
				},
			],
			[{ id: "wi-dependent:autodispatch" }],
		]);
	}

	it("returns no-deferral when the dependent has no blocked_by_dependency comment", async () => {
		const context = {
			db: { select: () => selectChain([[]]) },
		} as unknown as BaseContext;
		await expect(
			autoDispatchDeferredAssignment(context, input),
		).resolves.toEqual({ dispatched: false, reason: "no-deferral" });
	});

	it("returns not-eligible when the assignment already has a child run", async () => {
		const chain = deferredAssignmentChain("already-spawned");
		const context = {
			db: { select: () => chain },
		} as unknown as BaseContext;
		await expect(
			autoDispatchDeferredAssignment(context, input),
		).resolves.toEqual({ dispatched: false, reason: "not-eligible" });
	});

	it("skips dispatch when another reconcile already holds the latch", async () => {
		const insertChain = {
			values: () => insertChain,
			onConflictDoNothing: () => insertChain,
			// Empty returning(): the latch insert conflicted — a prior reconcile won.
			returning: () => Promise.resolve([]),
		};
		const chain = deferredAssignmentChain(null);
		const context = {
			db: { select: () => chain, insert: () => insertChain },
		} as unknown as BaseContext;
		await expect(
			autoDispatchDeferredAssignment(context, input),
		).resolves.toEqual({ dispatched: false, reason: "already-latched" });
	});

	it("is fail-soft: a thrown db error becomes a dispatch-error outcome", async () => {
		await expect(
			autoDispatchDeferredAssignment(throwingContext(), input),
		).resolves.toMatchObject({ dispatched: false, reason: "dispatch-error" });
	});
});

describe("classifyDelegationFailureRecovery", () => {
	it("separates a dispatch that never landed from a silent child", () => {
		// The child never received the work order, so its liveness is not the
		// question and the fix is simply to dispatch again. Reporting this as a
		// child-runtime timeout makes a dispatch failure read as a tedi fault.
		expect(
			classifyDelegationFailureRecovery(
				"dispatch_never_landed: Delegated child dispatch never reached the target runtime",
			),
		).toEqual({
			failureReason: "dispatch_never_landed",
			recoveryHints: ["redispatch_same_work_order", "verify_dispatch_ledger"],
		});
	});
});
