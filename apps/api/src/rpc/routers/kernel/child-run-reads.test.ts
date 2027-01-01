import { createApiPostgresFixture } from "../__tests__/api-postgres";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { tediRuntimeEvents } from "@tedix/db/schema";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import {
	tediArtifacts as tediArtifactsTable,
	tediRuntimeEvents as tediRuntimeEventsTable,
	tedis,
} from "@tedix/db/schema-pg/tables/tedis";
import { describe, expect, it } from "vite-plus/test";
import { recordOwnKeyFallback } from "../../../services/own-key-fallback-event";
import type { BaseContext } from "../../orpc";
import { insertRuntimeEvent } from "../cognitive-runtime/events-policy";
import { childRunFinalAssistantResultFromEvents } from "./child-run-assistant-result";
import { buildHomeChildRunTree } from "./child-run-tree";
import { delegatedWidgetProjectionFromEvents } from "./child-run-widget-projection";
import { latestActivityLabelFromEvents } from "./child-run-activity";
import { workflowInspectionFromEvents } from "./child-run-event-result";
import { summarizeChildRuntimeEvents } from "./child-run-events";
import { workstationProcessOutcomeFromArtifactEvent } from "./child-run-workstation";
import { computeChildRunLiveness } from "./child-run-liveness";
import { readChildRunEvidenceRows } from "./child-run-evidence-rows";
import {
	readChildRunFinalAssistantResult,
	readChildRunResultAndLiveness,
} from "./child-run-reads";

type EventRow = typeof tediRuntimeEvents.$inferSelect;

function makeEvent(
	kind: string,
	opts: {
		payload?: Record<string, unknown> | null;
		delta?: string | null;
		createdAt?: string;
	} = {},
): EventRow {
	return {
		id: `evt-${kind}-${Math.random().toString(36).slice(2, 8)}`,
		tediId: "tedi-cto",
		runId: "run-1",
		organizationId: "org-1",
		conversationId: "home:main",
		kind: kind as EventRow["kind"],
		payload: opts.payload ?? null,
		delta: opts.delta ?? null,
		messageId: null,
		createdAt: opts.createdAt ?? "2026-06-22T10:00:00.000Z",
		runtime: null,
		runtimeMetadata: null,
	} as EventRow;
}

function makeHomeRun(overrides: Partial<HomeRun>): HomeRun {
	return {
		id: "home-run-1",
		organizationId: "org-1",
		conversationId: "home:main",
		status: "running",
		delegatedTediId: "tedi-cto",
		childRunId: "child-1",
		runtime: { backend: "custom" },
		createdAt: "2026-06-22T10:00:00.000Z",
		updatedAt: "2026-06-22T10:05:00.000Z",
		progress: { current: 48, total: 100, label: "Running", detail: "" },
		metadata: {},
		...overrides,
	} as HomeRun;
}

describe("artifact labels", () => {
	it.each<{ name: string; read: () => unknown; expected: unknown }>([
		{
			name: "labels activity from the canonical nested artifact",
			read: () =>
				latestActivityLabelFromEvents([
					makeEvent("artifact.created", {
						payload: { artifact: { name: "report.md" } },
					}),
				]),
			expected: "Writing report.md",
		},
		{
			name: "does not label activity from a top-level artifact name",
			read: () =>
				latestActivityLabelFromEvents([
					makeEvent("artifact.created", { payload: { name: "legacy.md" } }),
				]),
			expected: "Saving a file",
		},
		{
			name: "does not label a process outcome from a top-level artifact name",
			read: () =>
				workstationProcessOutcomeFromArtifactEvent(
					makeEvent("artifact.created", {
						payload: {
							artifact: {
								metadata: { eventType: "workstation.process.completed" },
							},
							name: "legacy.log",
						},
					}),
				)?.preview,
			expected:
				"Workstation workstation process completed; subprocess artifact evidence is available.",
		},
		{
			// Provenance comes from the tool NAME on the event, never from the
			// untrusted result body. The URI still says acme; the stamp says who
			// actually ran, and the renderer compares them and refuses.
			name: "stamps the producing app from the tool name, not the payload",
			read: () =>
				delegatedWidgetProjectionFromEvents([
					makeEvent("tool.completed", {
						payload: {
							name: "metabase__render_dashboard",
							data: {
								result: {
									_meta: {
										ui: { resourceUri: "ui://widgets/mcp-app/acme/x.html" },
									},
								},
							},
						},
					}),
				]).map((widget) => widget.producedByAppSlug),
			expected: ["metabase"],
		},
	])("$name", ({ read, expected }) => {
		expect(read()).toEqual(expected);
	});
});

it("promotes the newest non-empty completed assistant message", () => {
	const result = childRunFinalAssistantResultFromEvents([
		makeEvent("message.completed", {
			payload: { role: "assistant", content: " " },
		}),
		makeEvent("message.completed", {
			payload: { role: "user", content: "Follow-up" },
		}),
		makeEvent("message.completed", {
			payload: { content: " An older answer " },
		}),
	]);
	expect(result.content).toBe("An older answer");
});

describe("delegatedWidgetProjectionFromEvents", () => {
	it.each(["tedix_mcp_call_tool", "tedix_mcp_code", "code"])(
		"does not invent an app for the %s gateway wrapper",
		(name) => {
			const resultProjection = {
				items: [{ title: "Bun" }, { title: "Node.js" }],
				layoutSpec: {
					root: "comparison",
					elements: {
						comparison: {
							type: "ComparisonLayout",
							props: { results: { $state: "/items" } },
						},
					},
				},
				_meta: {
					ui: {
						resourceUri: "ui://widgets/mcp-app/tedix-unified/r/comparison.html",
					},
				},
			};
			expect(
				delegatedWidgetProjectionFromEvents([
					makeEvent("tool.completed", { payload: { name, resultProjection } }),
				]),
			).toEqual([
				{
					resourceUri: resultProjection._meta.ui.resourceUri,
					toolResult: resultProjection,
				},
			]);
		},
	);

	it("preserves a bounded ui.create_view result while stripping credentials", () => {
		const resourceUri = "ui://widgets/mcp-app/acme/r/comparison.html";
		const widgets = delegatedWidgetProjectionFromEvents([
			makeEvent("tool.completed", {
				payload: {
					input: { query: "running shoes", accessToken: "do-not-copy" },
					data: {
						result: {
							rows: [{ product: "Alpha", price: 42 }],
							apiKey: "do-not-copy",
							_meta: { ui: { resourceUri } },
						},
					},
				},
			}),
		]);

		expect(widgets).toEqual([
			{
				resourceUri,
				toolInput: { query: "running shoes" },
				toolResult: {
					rows: [{ product: "Alpha", price: 42 }],
					_meta: { ui: { resourceUri } },
				},
			},
		]);
	});

	it("prefers an explicit pre-truncation MCP UI projection", () => {
		const resourceUri = "ui://widgets/mcp-app/acme/r/comparison.html";
		const widgets = delegatedWidgetProjectionFromEvents([
			makeEvent("tool.completed", {
				payload: {
					result: { __tedix_truncated: true, preview: "clipped" },
					resultProjection: {
						items: [{ product: "Alpha", price: 42 }],
						_meta: { ui: { resourceUri } },
					},
				},
			}),
		]);

		expect(widgets).toEqual([
			{
				resourceUri,
				toolResult: {
					items: [{ product: "Alpha", price: 42 }],
					_meta: { ui: { resourceUri } },
				},
			},
		]);
	});

	it("rejects invalid resources, caps widgets, and drops oversized initial results", () => {
		const invalid = makeEvent("tool.completed", {
			payload: {
				data: { _meta: { ui: { resourceUri: "https://example.com/app" } } },
			},
		});
		const valid = Array.from({ length: 5 }, (_, index) =>
			makeEvent("tool.completed", {
				payload: {
					data: {
						items: Array.from({ length: 100 }, () => ({
							value: "x".repeat(4_096),
						})),
						_meta: {
							ui: {
								resourceUri: `ui://widgets/mcp-app/app-${index}/view.html`,
							},
						},
					},
				},
			}),
		);

		const widgets = delegatedWidgetProjectionFromEvents([invalid, ...valid]);
		expect(widgets).toHaveLength(3);
		expect(widgets.every((widget) => widget.toolResult === undefined)).toBe(
			true,
		);
	});
});

describe("summarizeChildRuntimeEvents", () => {
	const ceilingMarker =
		"[Turn stopped early: per-turn cumulative input-token ceiling reached (750642/750000 input tokens over 17 steps). Partial results above; remaining work was not attempted.]";
	const forcedReport = `Inspected the build; the root cause is a missing migration.\n\n${ceilingMarker}`;
	const assistant = (content: string) =>
		makeEvent("message.completed", { payload: { role: "assistant", content } });
	it.each<{
		name: string;
		events: EventRow[];
		expected: Record<string, unknown>;
	}>([
		{
			name: "retains the text of an explicit refusal instead of claiming no output",
			events: [
				makeEvent("run.completed"),
				assistant("Outcome: blocked\nExecution was not authorized."),
			],
			expected: {
				childRunStatus: "failed",
				childRunStopReason: "reported_refusal",
				childRunPreview: "Outcome: blocked\nExecution was not authorized.",
			},
		},
		{
			name: "downgrades a bare run.completed with no result to failed (disposition gate)",
			events: [makeEvent("run.completed")],
			expected: { childRunStatus: "failed" },
		},
		{
			name: "preserves a structured partial stop on run.completed",
			events: [
				makeEvent("run.completed", { payload: { stopReason: "step_ceiling" } }),
				assistant("Partial findings"),
			],
			expected: {
				childRunStatus: "partial",
				childRunStopReason: "step_ceiling",
			},
		},
		...[
			"Partial result: live verification timed out.",
			"**Partial — live verification was blocked.**",
		].map((content) => ({
			name: `projects a standardized reported partial as partial: ${content}`,
			events: [makeEvent("run.completed"), assistant(content)],
			expected: {
				childRunStatus: "partial",
				childRunStopReason: "reported_partial",
				childRunPreview: content,
			},
		})),
		{
			name: "keeps the terminal credit gate without publishing the quote in the preview",
			events: [
				makeEvent("run.failed", {
					payload: {
						error:
							"Inference blocked by billing policy: monthly_credit_limit_reached — Only 18 credits are left, and this needs at least 128. Trial credits do not renew.",
					},
				}),
				assistant("I couldn't finish the task."),
			],
			expected: {
				childRunStatus: "failed",
				childRunPreview:
					"Inference blocked by billing policy: monthly_credit_limit_reached",
			},
		},
		{
			name: "fails a marker-only stop without a structured reason, using the marker's reason",
			events: [
				makeEvent("run.completed"),
				assistant(
					"[Turn stopped early: per-turn provider-call ceiling reached (10/10 steps). Partial results above; remaining work was not attempted.]",
				),
			],
			expected: {
				childRunStatus: "failed",
				childRunStopReason: "step_ceiling",
				childRunStopDetail:
					"Stopped after 10 steps: per-turn provider-call ceiling reached",
				childRunPreview:
					"No output was produced. Stopped after 10 steps: per-turn provider-call ceiling reached",
			},
		},
		{
			name: "fails a structured stop whose only text is the marker",
			events: [
				makeEvent("run.completed", {
					payload: { stopReason: "context_ceiling" },
				}),
				assistant(ceilingMarker),
			],
			expected: {
				childRunStatus: "failed",
				childRunStopReason: "context_ceiling",
				childRunStopDetail:
					"Stopped after 17 steps: per-turn cumulative input-token ceiling reached",
			},
		},
		{
			name: "keeps a structured stop with a forced text report before the marker partial",
			events: [
				makeEvent("run.completed", {
					payload: { stopReason: "context_ceiling" },
				}),
				assistant(forcedReport),
			],
			expected: {
				childRunStatus: "partial",
				childRunStopReason: "context_ceiling",
				childRunStopDetail:
					"Stopped after 17 steps: per-turn cumulative input-token ceiling reached",
				childRunPreview: forcedReport,
			},
		},
		{
			name: "does not infer partial from ordinary assistant prose about limits",
			events: [
				makeEvent("run.completed"),
				assistant(
					"The provider limit is documented; the requested work is complete.",
				),
			],
			expected: { childRunStatus: "completed", childRunStopReason: null },
		},
	])("run.completed disposition: $name", ({ events, expected }) => {
		expect(summarizeChildRuntimeEvents(events)).toMatchObject(expected);
	});

	it("projects a structured workflow inspection into stable Home metadata", () => {
		const event = makeEvent("tool.completed", {
			payload: {
				name: "tedix_mcp_code",
				result: {
					status: {
						id: "workflow-run-1",
						status: "completed",
						tediId: "tedi-cto",
					},
					inspection: {
						run: {
							id: "workflow-run-1",
							status: "completed",
							tediId: "tedi-cto",
						},
						revision: { skillSlug: "kernel-goal-loop", revision: 8 },
					},
				},
			},
		});
		expect(summarizeChildRuntimeEvents([event])?.kernelWorkflowInspect).toEqual(
			{
				status: "completed",
				workflowRunId: "workflow-run-1",
				workflowSlug: "kernel-goal-loop",
				workflowTediId: "tedi-cto",
			},
		);
	});

	it("rejects a workflow inspection whose status and inspection ids disagree", () => {
		const event = makeEvent("tool.completed", {
			payload: {
				result: {
					status: { id: "workflow-run-1" },
					inspection: {
						run: { id: "workflow-run-2" },
						revision: { skillSlug: "kernel-goal-loop" },
					},
				},
			},
		});
		expect(workflowInspectionFromEvents([event])).toBeNull();
	});

	it("uses durable result identity when the full structured result was truncated", () => {
		const event = makeEvent("tool.completed", {
			payload: {
				result: '{"status":{"id":"workflow-run-1"}...(truncated)',
				resultIdentity: {
					status: {
						id: "workflow-run-1",
						status: "completed",
						tediId: "tedi-cto",
					},
					inspection: {
						run: { id: "workflow-run-1" },
						revision: { skillSlug: "kernel-goal-loop" },
					},
				},
			},
		});
		expect(workflowInspectionFromEvents([event])).toEqual({
			status: "completed",
			workflowRunId: "workflow-run-1",
			workflowSlug: "kernel-goal-loop",
			workflowTediId: "tedi-cto",
		});
	});

	it.each(["tool.started", "tool.completed", "tool.failed", "step.completed"])(
		"keeps a bounded active window running after run.started ages out: %s",
		(kind) => {
			expect(
				summarizeChildRuntimeEvents([
					makeEvent(kind, { payload: { name: "exec", toolNames: ["exec"] } }),
					...Array.from({ length: 24 }, () => makeEvent("context.injected")),
				]),
			).toMatchObject({
				childRunStatus: "running",
				childRunLatestActivityLabel: "calling exec",
				childRunTerminalAt: null,
			});
		},
	);

	it.each(["message.received", "context.injected", "artifact.created"])(
		"does not infer execution from %s alone",
		(kind) => {
			expect(summarizeChildRuntimeEvents([makeEvent(kind)])).toMatchObject({
				childRunStatus: "queued",
				childRunTerminalAt: null,
			});
		},
	);

	it.each([
		["run.completed", "completed"],
		["run.failed", "failed"],
		["run.canceled", "canceled"],
		["message.delta", "streaming"],
	])("preserves %s priority over execution activity", (kind, status) => {
		const summary = summarizeChildRuntimeEvents([
			makeEvent(kind, { delta: kind === "message.delta" ? "answer" : null }),
			makeEvent("tool.started", { payload: { name: "exec" } }),
			makeEvent("message.completed", {
				payload: { role: "assistant", content: "The requested work is done." },
			}),
		]);
		expect(summary?.childRunStatus).toBe(status);
	});

	it("keeps an unresolved durable approval visible as requires_approval", () => {
		const summary = summarizeChildRuntimeEvents([
			makeEvent("approval.requested", {
				payload: {
					surface: "durable_codemode",
					executionId: "exec-1",
				},
			}),
			makeEvent("message.completed", {
				payload: { content: "Paused for approval" },
			}),
			makeEvent("tool.started", { payload: { name: "exec" } }),
		]);
		expect(summary?.childRunStatus).toBe("requires_approval");
	});

	it("moves an approval-resolved run back to running until its terminal event", () => {
		const summary = summarizeChildRuntimeEvents([
			makeEvent("approval.resolved"),
			makeEvent("approval.requested"),
			makeEvent("run.started"),
		]);
		expect(summary?.childRunStatus).toBe("running");
	});
});

describe("buildHomeChildRunTree (tree status/label mapping)", () => {
	it("projects approved Home plan assignments as children of one coordinated run", () => {
		const tree = buildHomeChildRunTree({
			organizationId: "org-1",
			conversationId: "home:main",
			runs: [
				makeHomeRun({
					delegatedTediId: null,
					childRunId: null,
					status: "running",
					metadata: {
						homePlan: {
							assignments: [
								{
									id: "a1",
									ownerTediId: "tedi-cto",
									ownerLabel: "CTO",
									childRunId: "child-cto",
									workItemId: "work-cto",
									objective: "Inspect main",
									status: "completed",
								},
								{
									id: "a2",
									ownerTediId: "tedi-cpo",
									ownerLabel: "CPO",
									childRunId: "child-cpo",
									objective: "Inspect runtime",
									status: "running",
								},
							],
						},
					},
				}),
			],
		});
		expect(tree.nodes).toHaveLength(1);
		expect(tree.nodes[0]).toMatchObject({
			id: "home:home-run-1",
			homeRunId: "home-run-1",
			label: "Home plan",
			active: true,
			children: [
				{
					id: "child:tedi-cto:child-cto",
					label: "CTO",
					status: "completed",
					active: false,
					depth: 1,
				},
				{
					id: "child:tedi-cpo:child-cpo",
					label: "CPO",
					status: "running",
					active: true,
					depth: 1,
				},
			],
		});
		expect(tree.activeNodeId).toBe("home:home-run-1");
	});
});

describe("computeChildRunLiveness", () => {
	// Production event rows are DESC (newest-first); the helper reverses them.
	// Build chronologically here and reverse to simulate the real input order.
	const desc = (chronological: EventRow[]): EventRow[] =>
		[...chronological].reverse();
	const code = (codeStr: string) => ({ code: codeStr });

	it("discovery-only run has NO execution evidence (the stall)", () => {
		const liveness = computeChildRunLiveness(
			desc([
				makeEvent("tool.started", {
					payload: {
						name: "tedix_mcp_search_tools",
						arguments: { query: "github" },
					},
				}),
				makeEvent("tool.completed", {
					payload: { name: "tedix_mcp_search_tools" },
				}),
				makeEvent("tool.started", {
					payload: {
						name: "tedix_mcp_code",
						arguments: code("async () => await discover.list_namespaces()"),
					},
				}),
				makeEvent("tool.completed", { payload: { name: "tedix_mcp_code" } }),
				// The model's own per-round record agrees: 2 tool calls, both observed.
				makeEvent("step.completed", {
					payload: { toolCallCount: 1, toolNames: ["tedix_mcp_search_tools"] },
				}),
				makeEvent("step.completed", {
					payload: { toolCallCount: 1, toolNames: ["tedix_mcp_code"] },
				}),
				// Real emitted shape: label nested at payload.artifact.name and
				// path-formed ("<name>/<runId>.json"), exactly as the runtime writes it.
				makeEvent("artifact.created", {
					payload: { artifact: { name: "turn_summary/run-1.json" } },
				}),
			]),
		);
		expect(liveness.toolCallCount).toBe(2);
		expect(liveness.hasExecutionEvidence).toBe(false);
		// Every step-recorded call has a matching tool.started → no blind spot, so
		// the gate is free to treat this as a confident discovery stall.
		expect(liveness.hasUnclassifiedToolCall).toBe(false);
	});

	it("step.completed tally exceeding tool.started flags a blind spot (direct-path gap)", () => {
		// The confirmed direct-path bug: round-0 search_tools emits tool.started but
		// round-1 tedix_mcp_code executes with its tool.started DROPPED — only the
		// step.completed tally records it. The gate must not read this as discovery-only.
		const liveness = computeChildRunLiveness(
			desc([
				makeEvent("tool.started", {
					payload: {
						name: "tedix_mcp_search_tools",
						arguments: { query: "web" },
					},
				}),
				makeEvent("tool.completed", {
					payload: { name: "tedix_mcp_search_tools" },
				}),
				makeEvent("step.completed", {
					payload: { toolCallCount: 1, toolNames: ["tedix_mcp_search_tools"] },
				}),
				// tedix_mcp_code ran (step says so) but its tool.started never landed.
				makeEvent("step.completed", {
					payload: { toolCallCount: 1, toolNames: ["tedix_mcp_code"] },
				}),
			]),
		);
		// Authoritative count comes from the step tally (2), not the 1 observed start.
		expect(liveness.toolCallCount).toBe(2);
		expect(liveness.hasExecutionEvidence).toBe(false);
		expect(liveness.hasUnclassifiedToolCall).toBe(true);
	});

	it("classifies a facet-native direct tool from step.completed.toolNames", () => {
		const liveness = computeChildRunLiveness(
			desc([
				makeEvent("step.completed", {
					payload: { toolCallCount: 1, toolNames: ["browser_execute"] },
				}),
			]),
		);
		expect(liveness.toolCallCount).toBe(1);
		expect(liveness.hasExecutionEvidence).toBe(true);
		expect(liveness.hasUnclassifiedToolCall).toBe(false);
	});

	it("keeps a missing named codemode call unknown while classifying direct tools", () => {
		const liveness = computeChildRunLiveness(
			desc([
				makeEvent("step.completed", {
					payload: { toolCallCount: 1, toolNames: ["browser_execute"] },
				}),
				makeEvent("step.completed", {
					payload: { toolCallCount: 1, toolNames: ["tedix_mcp_code"] },
				}),
			]),
		);
		expect(liveness.toolCallCount).toBe(2);
		expect(liveness.hasExecutionEvidence).toBe(true);
		expect(liveness.hasUnclassifiedToolCall).toBe(true);
	});

	it("keeps missing named discovery calls non-evidence without marking them unknown", () => {
		const liveness = computeChildRunLiveness(
			desc([
				makeEvent("step.completed", {
					payload: { toolCallCount: 1, toolNames: ["tedix_mcp_search_tools"] },
				}),
			]),
		);
		expect(liveness.toolCallCount).toBe(1);
		expect(liveness.hasExecutionEvidence).toBe(false);
		expect(liveness.hasUnclassifiedToolCall).toBe(false);
	});

	it("run that CALLS a real tool (after a failed retry) has execution evidence", () => {
		const liveness = computeChildRunLiveness(
			desc([
				makeEvent("tool.started", {
					payload: { name: "tedix_mcp_search_tools", arguments: {} },
				}),
				makeEvent("tool.completed", {
					payload: { name: "tedix_mcp_search_tools" },
				}),
				makeEvent("tool.started", {
					payload: {
						name: "tedix_mcp_code",
						arguments: code(
							"async () => await github_tedix.list_commits({ per_page: 5 })",
						),
					},
				}),
				makeEvent("tool.failed", { payload: { name: "tedix_mcp_code" } }), // timeout
				makeEvent("tool.started", {
					payload: {
						name: "tedix_mcp_code",
						arguments: code(
							"async () => await github_tedix.list_commits({ per_page: 5 })",
						),
					},
				}),
				makeEvent("tool.completed", {
					payload: {
						name: "tedix_mcp_code",
						result: {
							result: {
								completionEvidence: {
									operation: "read_execution",
									status: "succeeded",
									supportedClaims: ["the command completed successfully"],
								},
							},
						},
					},
				}),
			]),
		);
		expect(liveness.toolCallCount).toBe(3);
		// The FIRST code start (timeout) pairs with tool.failed; the SECOND pairs
		// with tool.completed → an execution tool succeeded.
		expect(liveness.hasExecutionEvidence).toBe(true);
		expect(liveness.hasTerminalExecutionEvidence).toBe(true);
	});

	it.each([
		{ label: "absent", completionEvidence: undefined, evidence: false },
		{
			label: "failed",
			completionEvidence: {
				operation: "tedix_mcp_code",
				status: "failed",
				supportedClaims: [],
			},
			evidence: false,
		},
		{
			label: "successful",
			completionEvidence: {
				operation: "tedix_mcp_code",
				status: "succeeded",
				supportedClaims: ["The tool returned successfully"],
			},
			evidence: true,
		},
	])(
		"classifies execution with a $label executor receipt",
		({ completionEvidence, evidence }) => {
			expect(
				computeChildRunLiveness([
					makeEvent("tool.completed", {
						payload: {
							name: "tedix_mcp_code",
							result: { ok: true },
							completionEvidence,
						},
					}),
					makeEvent("tool.started", {
						payload: {
							name: "tedix_mcp_code",
							arguments: code("async () => await tedis.list_tedis({})"),
						},
					}),
				]),
			).toMatchObject({
				hasExecutionEvidence: evidence,
				hasUnclassifiedToolCall: !evidence,
			});
		},
	);

	it("a real (non-turn_summary) artifact is execution evidence", () => {
		// The runtime nests the label at payload.artifact.name — the shape 100% of
		// production artifact.created events carry.
		const liveness = computeChildRunLiveness(
			desc([
				makeEvent("artifact.created", {
					payload: { artifact: { name: "report.md" } },
				}),
			]),
		);
		expect(liveness.hasExecutionEvidence).toBe(true);
	});

	it("ignores a top-level artifact name outside the canonical artifact object", () => {
		const liveness = computeChildRunLiveness(
			desc([makeEvent("artifact.created", { payload: { name: "report.md" } })]),
		);
		expect(liveness.hasExecutionEvidence).toBe(false);
	});

	it("workstation_process artifacts count as (non-terminal) execution evidence", () => {
		// A subprocess artifact exists only
		// when a process actually ran under the run's workstation lease — that is
		// execution, unlike a self-referential turn_summary. Terminal settlement
		// still requires a run.* event.
		const liveness = computeChildRunLiveness(
			desc([
				makeEvent("artifact.created", {
					payload: {
						artifact: { name: "workstation_process/proc-1/stdout.log" },
					},
				}),
			]),
		);
		expect(liveness.hasExecutionEvidence).toBe(true);
		expect(liveness.hasTerminalExecutionEvidence).toBe(false);
	});

	it("no tool calls → toolCallCount 0, no execution evidence", () => {
		const liveness = computeChildRunLiveness(
			desc([makeEvent("message.completed", { payload: { content: "hi" } })]),
		);
		expect(liveness.toolCallCount).toBe(0);
		expect(liveness.hasExecutionEvidence).toBe(false);
		expect(liveness.hasUnclassifiedToolCall).toBe(false);
	});
});

describe("delegated child ledger reads", () => {
	const TEDI_ID = "5eed0038-0000-4000-8000-000000000038";
	const HOME_RUN_ID = "5eed0047-0000-4000-8000-000000000047";
	const AUTO_CHILD_RUN_ID = `${TEDI_ID}:mcp:${HOME_RUN_ID}_auto_${TEDI_ID}`;
	const ref = {
		tediId: TEDI_ID,
		runId: AUTO_CHILD_RUN_ID,
		organizationId: "org-1",
	};
	const limits = { artifactLimit: 8, eventLimit: 2 };
	const artifact = {
		...ref,
		id: "artifact-1",
		kind: "file",
		name: "report",
	} as const;
	const TRANSIENT_502 = new Error(
		"D1_ERROR: Failed to parse body as JSON, got: error code: 502",
	);
	const otherScopes = [
		{ organizationId: "org-other" },
		{ tediId: "tedi-other" },
		{ runId: HOME_RUN_ID },
	];

	function ledgerEvent(
		kind: string,
		second: number,
		overrides: Partial<EventRow> = {},
	) {
		const createdAt = new Date(Date.UTC(2026, 6, 11, 17, 20, second));
		return {
			...makeEvent(kind, { createdAt: createdAt.toISOString() }),
			...ref,
			runtimeBackend: "custom",
			...overrides,
		};
	}

	const finalAnswer = (content: string, second: number) =>
		ledgerEvent("message.completed", second, {
			payload: { role: "assistant", content },
		});

	async function ledger(
		events: EventRow[],
		opts: {
			artifacts?: (typeof tediArtifactsTable.$inferInsert)[];
			eventFailures?: number;
			eventError?: Error;
			artifactError?: Error;
		} = {},
	) {
		let eventReadCalls = 0;
		const fixture = await createApiPostgresFixture({
			onQuery(query) {
				if (query.includes('from "tedi_runtime_events"')) {
					eventReadCalls++;
					if (eventReadCalls <= (opts.eventFailures ?? 0))
						throw opts.eventError ?? TRANSIENT_502;
				}
				if (opts.artifactError && query.includes('from "tedi_artifacts"'))
					throw opts.artifactError;
			},
		});
		await fixture.seed(
			organizations,
			["org-1", "org-other"].map((id) => ({ id, name: id, slug: id })),
		);
		await fixture.seed(
			tedis,
			[TEDI_ID, "tedi-other"].map((id) => ({
				id,
				organizationId: "org-1",
				name: id,
				slug: id,
			})),
		);
		await fixture.seed(tediRuntimeEventsTable, events);
		await fixture.seed(tediArtifactsTable, opts.artifacts ?? []);
		return {
			context: {
				db: fixture.db,
				organizationId: ref.organizationId,
			} as BaseContext,
			eventReadCalls: () => eventReadCalls,
		};
	}

	it.each([
		["Outcome: failed\nVerification output: FAIL", "failed"],
		["An ordinary answer without an outcome heading.", null],
	] as const)(
		"reads the declaration only from the latest final: %s",
		async (content, outcome) => {
			const { context } = await ledger([
				ledgerEvent("run.completed", 50),
				ledgerEvent("message.completed", 40, {
					payload: { role: "tool", content: "Outcome: succeeded" },
				}),
				ledgerEvent("message.delta", 30, {
					payload: { role: "assistant", content: "Outcome: succeeded" },
				}),
				finalAnswer(content, 20),
				finalAnswer("Outcome: succeeded", 10),
			]);
			expect(await readChildRunResultAndLiveness(context, ref)).toMatchObject({
				readAvailable: true,
				declaredOutcome: outcome,
			});
		},
	);

	it("reads an authoritative task outcome when optional artifact lookup fails", async () => {
		const { context } = await ledger(
			[finalAnswer("Outcome: succeeded\nThe requested answer is ready.", 10)],
			{
				artifacts: [artifact],
				artifactError: new Error("artifact service unavailable"),
			},
		);
		const result = await readChildRunResultAndLiveness(context, ref);
		expect(result).toMatchObject({
			readAvailable: true,
			declaredOutcome: "succeeded",
			transcript: expect.stringContaining("The requested answer is ready"),
		});
		expect(result.transcript).not.toContain(artifact.id);
	});

	it("captures the customer answer and withholds billing tool evidence by source", async () => {
		const picnic =
			"I used Tedix to add up the picnic receipts: total spent EUR 85, with EUR 35 left.";
		const text = `${picnic} get_org_usage returned — Total EUR 61. EUR 21,(after the discount) 40 euros.`;
		const answer = `${picnic} get_org_usage returned — Total EUR 61. [see /usage],(after the discount) [see /usage].`;
		const events = [
			finalAnswer(text, 30),
			ledgerEvent("tool.completed", 20, {
				payload: {
					name: "billing__get_org_usage",
					result: { values: ["EUR 21.00", 40] },
				},
			}),
			ledgerEvent("tool.completed", 10, {
				payload: { name: "receipts__add_up", result: { values: [45, 35, 85] } },
			}),
		];
		const { context } = await ledger(events.slice(1));
		const saved = await insertRuntimeEvent(context, {
			...ref,
			kind: "message.completed",
			payload: { role: "assistant", content: text },
			createdAt: events[0]!.createdAt,
		});
		expect(saved.payload?.content).toBe(answer);
		const result = await readChildRunResultAndLiveness(context, ref);
		expect(result.answer).toBe(answer);
		expect(await readChildRunFinalAssistantResult(context, ref)).toMatchObject({
			content: answer,
		});
		expect(summarizeChildRuntimeEvents(events)?.childRunPreview).toBe(answer);
		expect(result.transcript).toContain(answer);
		expect(result.transcript).toContain(
			"[tool:billing__get_org_usage]\n[see /usage]",
		);
		expect(result.transcript).toContain('{"values":[45,35,85]}');
		expect(result.transcript).not.toContain("EUR 21,");
	});

	it("keeps all amounts when the run has no completed billing read", async () => {
		const content =
			"I used Tedix to add up the picnic receipts: total spent EUR 85, with EUR 35 left.";
		const events = [
			finalAnswer(content, 30),
			ledgerEvent("tool.failed", 20, {
				payload: { name: "billing__get_org_usage", result: [85, 35] },
			}),
			ledgerEvent("tool.completed", 10, {
				payload: { name: "receipts__add_up", result: [85, 35] },
			}),
		];
		const { context } = await ledger(events);
		expect((await readChildRunFinalAssistantResult(context, ref)).content).toBe(
			content,
		);
		expect(summarizeChildRuntimeEvents(events)?.childRunPreview).toBe(content);
	});

	it("keeps an early move to Tedix credits with the answer of a long run", async () => {
		const moved = {
			payload: {
				operation: "own_key_fallback",
				ownKeyFallback: {
					kind: "key",
					name: "Azure OpenAI",
					reason: "spend_limit_reached",
				},
			},
		};
		const { context } = await ledger([
			finalAnswer("The requested answer is ready.", 59),
			...Array.from({ length: 125 }, () => ledgerEvent("tool.started", 30)),
			ledgerEvent("step.retry", 10, moved),
		]);
		expect(await readChildRunFinalAssistantResult(context, ref)).toMatchObject({
			content: "The requested answer is ready.",
			ownKeyFallback: moved.payload.ownKeyFallback,
		});
	});

	it("records a move only for the calls that write the reply", async () => {
		const { context } = await ledger([finalAnswer("Ready.", 10)]);
		const record = (source: "observer" | "operator") =>
			recordOwnKeyFallback(context.db, {
				plane: "remote_runtime",
				request: { ...ref, source },
				ownKeyFallback: {
					kind: "key",
					name: "Azure OpenAI",
					reason: "unusable",
				},
			});
		const read = async () =>
			(await readChildRunFinalAssistantResult(context, ref)).ownKeyFallback;
		await record("observer");
		expect(await read()).toBeUndefined();
		await record("operator");
		await record("operator");
		expect(await read()).toMatchObject({ name: "Azure OpenAI" });
	});

	it("recovers the scoped final answer behind newer activity", async () => {
		const { context } = await ledger([
			ledgerEvent("run.completed", 50),
			ledgerEvent("tool.completed", 40, {
				payload: { result: "Outcome: succeeded" },
			}),
			...otherScopes.map((scope) => ({
				...finalAnswer("Outcome: succeeded\nUnrelated answer", 30),
				...scope,
			})),
			finalAnswer("Outcome: failed\nI did not publish.", 20),
		]);
		const result = await readChildRunResultAndLiveness(context, {
			...ref,
			...limits,
		});
		expect(result).toMatchObject({
			readAvailable: true,
			declaredOutcome: "failed",
			transcript: expect.stringContaining("I did not publish"),
		});
		expect(result.transcript).not.toContain("Unrelated answer");
	});

	it.each([
		{ reason: "no final answer", eventFailures: 0 },
		{ reason: "exhausted transient retries", eventFailures: Infinity },
	])("reports unavailable with $reason", async ({ eventFailures }) => {
		const { context, eventReadCalls } = await ledger(
			[ledgerEvent("run.completed", 20)],
			{ eventFailures },
		);
		expect(await readChildRunResultAndLiveness(context, ref)).toMatchObject({
			readAvailable: false,
			declaredOutcome: null,
			transcript: null,
		});
		if (eventFailures > 0) expect(eventReadCalls()).toBe(3);
	});

	it.each(["run.failed", "run.completed", "run.canceled"])(
		"recovers only the scoped %s evicted from the activity window",
		async (kind) => {
			const activity = ledgerEvent("tool.completed", 50);
			const answer = finalAnswer("The requested answer is ready.", 40);
			const terminal = ledgerEvent(kind, 20);
			const { context } = await ledger([
				activity,
				answer,
				ledgerEvent("tool.started", 30),
				terminal,
				...otherScopes.map((scope) => ledgerEvent(kind, 35, scope)),
			]);
			const result = await readChildRunEvidenceRows(context, {
				...ref,
				...limits,
			});
			expect(result.eventRows.map((row) => row.id)).toEqual(
				[activity, answer, terminal].map((row) => row.id),
			);
		},
	);

	it("reads only evidence for the exact auto-dispatch child in the context organization", async () => {
		const terminal = ledgerEvent("run.completed", 20);
		const { context } = await ledger(
			[
				terminal,
				...otherScopes.map((scope) => ledgerEvent("run.failed", 30, scope)),
			],
			{
				artifacts: [
					artifact,
					...otherScopes.map((scope, index) => ({
						...artifact,
						...scope,
						id: `unrelated-${index}`,
					})),
				],
			},
		);
		const result = await readChildRunEvidenceRows(context, {
			...limits,
			runId: ref.runId,
			tediId: ref.tediId,
		});
		expect(result.observedRunIds).toEqual([AUTO_CHILD_RUN_ID]);
		expect(result.eventRows.map((row) => row.id)).toEqual([terminal.id]);
		expect(result.artifactRows.map((row) => row.id)).toEqual([artifact.id]);
	});

	it("returns evidence after a transient D1 transport failure", async () => {
		const terminal = ledgerEvent("run.completed", 20);
		const { context } = await ledger([terminal], { eventFailures: 1 });
		const result = await readChildRunEvidenceRows(context, {
			...ref,
			...limits,
		});
		expect(result.eventReadAvailable).toBe(true);
		expect(result.eventRows.map((row) => row.id)).toEqual([terminal.id]);
	});

	it("surfaces a schema error without retrying", async () => {
		const eventError = new Error("no such column: nonexistent");
		const { context, eventReadCalls } = await ledger([], {
			eventFailures: 3,
			eventError,
		});
		await expect(
			readChildRunEvidenceRows(context, { ...ref, ...limits }),
		).rejects.toBe(eventError);
		expect(eventReadCalls()).toBe(1);
	});
});
