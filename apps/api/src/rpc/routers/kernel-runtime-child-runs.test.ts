import * as pgTables from "@tedix/db/schema-pg/core";
import "./__tests__/kernel-runtime-work-mocks";
import { describe, expect, it, vi } from "vite-plus/test";
import * as chatDispatchQueries from "@tedix/db/queries/chat-dispatch";
import {
	augmentTreeWithFanoutChildren,
	buildFanoutChildNodes,
} from "./kernel/child-run-tree";
import {
	readSingleChildRunSummary,
	readSingleChildRunObservation,
} from "./kernel/child-run-summary";
import { explicitDelegationNeedsEmbodiedSurface } from "./kernel-runtime/policy-normalization";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";

import {
	ORG_ID,
	normalizeKernelRuntimeRunInsert,
	createKernelRuntimeDb,
	createContext,
	createKernelRuntimeClient,
	childRuntimeEvent,
} from "./__tests__/kernel-runtime-db";

describe("childRunPreview structured-result envelope (Tedix OS Phase D)", () => {
	const project = kernelRuntimeTestHooks.childRunPreviewFromEventsForTest;

	function toolCompletedRow(payload: Record<string, unknown> | null) {
		return childRuntimeEvent({
			createdAt: "2026-06-18T00:00:01.000Z",
			id: "child-tool-completed",
			kind: "tool.completed",
			payload,
			runId: "child-run-1",
			tediId: "tedi-cto",
		});
	}

	function messageCompletedRow(content: string) {
		return childRuntimeEvent({
			createdAt: "2026-06-18T00:00:02.000Z",
			id: "child-message-completed",
			kind: "message.completed",
			payload: { role: "assistant", content },
			runId: "child-run-1",
			tediId: "tedi-cto",
		});
	}

	it("prefers the child's prose final message over a structured tool.completed payload", () => {
		// The tedi's own conclusion is the operator-facing answer — an
		// intermediate tool payload (test results, discovery listing) must not
		// bury it. The structured envelope survives as evidence, not as the
		// message preview.
		const data = {
			passed: 12,
			failed: 1,
			skipped: 0,
			total: 13,
			failing: [{ name: "auth › rejects expired token", status: "failed" }],
		};
		// Rows are stored newest-first (desc createdAt), matching the reader.
		const preview = project(
			[
				messageCompletedRow("Ran the suite — see results."),
				toolCompletedRow({ data }),
			],
			"Ran the suite — see results.",
		);
		expect(preview).toBe("Ran the suite — see results.");
	});

	it("emits the canonical envelope for a structured tool.completed payload when the child produced no message", () => {
		const data = {
			passed: 12,
			failed: 1,
			skipped: 0,
			total: 13,
			failing: [{ name: "auth › rejects expired token", status: "failed" }],
		};
		const preview = project([toolCompletedRow({ data })], null);
		expect(preview).toBe(
			`Raw result: \`\`\`json\n${JSON.stringify(data)}\n\`\`\``,
		);
	});

	it("lights the card from an agent-runtime tool.completed `payload.result` JSON string (no `data`, no message)", () => {
		// The agent runtime's MCP-client emitter (`recordToolEvent`) carries the raw
		// tool output as a JSON string under `payload.result`, never `payload.data`
		// (verified against the prod ledger). The `data ?? result` fallback must light
		// the same canonical envelope so message-less delegated tool work is not dark.
		const data = {
			results: [{ id: "fact-1", summary: "Tedix ships autonomous workers" }],
			total: 1,
		};
		const preview = project(
			[
				toolCompletedRow({
					name: "tedix_mcp_code",
					result: JSON.stringify(data),
				}),
			],
			null,
		);
		expect(preview).toBe(
			`Raw result: \`\`\`json\n${JSON.stringify(data)}\n\`\`\``,
		);
	});

	it("emits the canonical envelope when the final assistant message IS structured JSON (plan card)", () => {
		const plan = {
			title: "Launch checklist",
			steps: [
				{ label: "Draft RFC", status: "completed" },
				{ label: "Ship canary", status: "in_progress" },
			],
		};
		const content = JSON.stringify(plan);
		const preview = project([messageCompletedRow(content)], content);
		expect(preview).toBe(`Raw result: \`\`\`json\n${content}\n\`\`\``);
	});

	it("unwraps a fenced ```json final message into the canonical envelope", () => {
		const obj = { ok: true, count: 3 };
		const content = `\`\`\`json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
		const preview = project([messageCompletedRow(content)], content);
		expect(preview).toBe(
			`Raw result: \`\`\`json\n${JSON.stringify(obj)}\n\`\`\``,
		);
	});

	it("does not wrap a partial/malformed JSON-looking string", () => {
		const broken = '{"steps": [{"label": "Draft RFC"';
		const preview = project([messageCompletedRow(broken)], broken);
		expect(preview).toBe(broken);
	});

	// ── Fix 1: DESC-mispick ────────────────────────────────────────────────────

	it("multi-tool DESC-mispick: picks the STRUCTURED earlier result, not the most-recent error", () => {
		// Rows are DESC-createdAt. The most-recent tool.completed is an error;
		// the earlier one is a structured object. Fix 1 must skip the error and
		// return the structured envelope — not the raw "Execution error:" string.
		const structuredData = {
			results: [{ id: "fact-1", summary: "Tedix ships autonomous workers" }],
			total: 1,
		};
		const errorRow = childRuntimeEvent({
			createdAt: "2026-06-18T00:00:03.000Z", // most recent
			id: "child-tool-error",
			kind: "tool.completed",
			payload: { name: "search", result: "Execution error: scope timeout" },
			runId: "child-run-multi",
			tediId: "tedi-cto",
		});
		const structuredRow = childRuntimeEvent({
			createdAt: "2026-06-18T00:00:02.000Z", // earlier
			id: "child-tool-structured",
			kind: "tool.completed",
			payload: {
				name: "memory_search",
				result: JSON.stringify(structuredData),
			},
			runId: "child-run-multi",
			tediId: "tedi-cto",
		});
		// DESC order: error row is first
		const preview = project([errorRow, structuredRow], null);
		expect(preview).toBe(
			`Raw result: \`\`\`json\n${JSON.stringify(structuredData)}\n\`\`\``,
		);
	});

	it("tool-error-only run with no prose preview produces a humanized one-liner, not raw engine internals", () => {
		// All tool.completed rows are error strings, rawPreview is null.
		// The preview must be "Tool step errored: …", not the raw "Execution error:" string.
		const errorRow = childRuntimeEvent({
			createdAt: "2026-06-18T00:00:01.000Z",
			id: "child-tool-error-only",
			kind: "tool.completed",
			payload: {
				name: "exec",
				result:
					"Execution error: POST https://runtime.example/v1/run timed out after 30000ms",
			},
			runId: "child-run-error-only",
			tediId: "tedi-cto",
		});
		const preview = project([errorRow], null);
		expect(typeof preview).toBe("string");
		expect(preview).toMatch(/^Tool step errored:/);
		// Must not contain raw POST URL or Execution error prefix.
		expect(preview).not.toMatch(/^Execution error:/);
		expect(preview).not.toMatch(/POST https?:\/\//);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// Fix 2 & 4: run.failed humanized preview + structured-tool hasSubstantive gate
// ─────────────────────────────────────────────────────────────────────────────

describe("summarizeChildRuntimeEvents legibility fixes", () => {
	// Fix 2: run.failed with runtime_dropped reason

	// Fix 2: run.failed with a message containing a raw POST URL
	it("run.failed with raw Cloudflare POST URL in message → stripped preview", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const TEDI_ID = "tedi-cto";
		const RUN_ID = "child-run-cf-error";
		await db.seed(pgTables.tediRuntimeEvents, [
			childRuntimeEvent({
				createdAt: "2026-06-18T16:14:00.000Z",
				id: "child-run.failed-cf",
				kind: "run.failed",
				payload: {
					reason: "network_error",
					message:
						"Agent unreachable\nPOST https://agents.example/v1/dispatch\n503 Service Unavailable",
				},
				runId: RUN_ID,
				tediId: TEDI_ID,
			}),
		]);
		const summary = await readSingleChildRunSummary(context, {
			tediId: TEDI_ID,
			runId: RUN_ID,
		});
		expect(summary?.childRunStatus).toBe("failed");
		const preview = summary?.childRunPreview as string;
		expect(preview).not.toMatch(/POST https?:\/\//);
		expect(preview).not.toMatch(/503/);
		expect(preview).toMatch(/Agent unreachable/);
	});

	// Fix 4: structured-tool-only success is not downgraded to "failed"
	it("structured-tool-only success (tool.completed object, no message.completed) → status=completed, hasSubstantive=true", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const TEDI_ID = "tedi-cto";
		const RUN_ID = "child-run-tool-only";
		const structuredData = { answer: 42, unit: "widgets" };
		await db.seed(pgTables.tediRuntimeEvents, [
			childRuntimeEvent({
				createdAt: "2026-06-18T16:14:00.000Z",
				id: "child-run.completed",
				kind: "run.completed",
				runId: RUN_ID,
				tediId: TEDI_ID,
			}),
			childRuntimeEvent({
				createdAt: "2026-06-18T16:13:58.000Z",
				id: "child-tool-only",
				kind: "tool.completed",
				payload: { name: "compute", result: JSON.stringify(structuredData) },
				runId: RUN_ID,
				tediId: TEDI_ID,
			}),
		]);
		const summary = await readSingleChildRunSummary(context, {
			tediId: TEDI_ID,
			runId: RUN_ID,
		});
		expect(summary).not.toBeNull();
		// Must not be downgraded to "failed" by the disposition gate.
		expect(summary?.childRunStatus).toBe("completed");
		expect(summary?.childRunPreview).toBe(
			`Raw result: \`\`\`json\n${JSON.stringify(structuredData)}\n\`\`\``,
		);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// latestActivityLabel — live-panel "calling <tool>" surface
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// readSingleChildRunSummary — crash-lease sweep self-heal
// ─────────────────────────────────────────────────────────────────────────────

describe("readSingleChildRunSummary", () => {
	const TEDI_ID = "tedi-cto";
	const CHILD_RUN_ID = "child-run-1";

	it("keeps a workstation subprocess artifact non-terminal when run.completed is missing", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		await db.seed(pgTables.tediRuntimeEvents, [
			childRuntimeEvent({
				createdAt: "2026-06-18T16:14:00.000Z",
				id: "child-artifact-terminal",
				kind: "artifact.created",
				payload: {
					artifact: {
						name: "workstation_process/install/evidence.json",
						metadata: {
							source: "workstation_process",
							processId: "install",
							eventType: "workstation.process.completed",
							exitCode: 0,
						},
					},
				},
				runId: CHILD_RUN_ID,
				tediId: TEDI_ID,
			}),
			childRuntimeEvent({
				createdAt: "2026-06-18T16:13:00.000Z",
				id: "child-run.started",
				kind: "run.started",
				runId: CHILD_RUN_ID,
				tediId: TEDI_ID,
			}),
		]);
		const summary = await readSingleChildRunSummary(context, {
			tediId: TEDI_ID,
			runId: CHILD_RUN_ID,
		});
		expect(summary).toMatchObject({
			childRunStatus: "running",
			childRunLatestEventKind: "artifact.created",
			childRunTerminalAt: null,
			childRunTerminalEventKind: null,
		});
		expect(summary?.childRunPreview).toContain("process install completed");
	});

	it("distinguishes an unavailable child ledger from a healthy empty ledger", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const ref = {
			organizationId: ORG_ID,
			tediId: TEDI_ID,
			runId: CHILD_RUN_ID,
		};
		expect(await readSingleChildRunObservation(context, ref)).toEqual({
			summary: null,
			readAvailable: true,
		});
		db.controls.childRuntimeSelectError = new Error(
			"D1_ERROR: Failed to parse body as JSON, got: Error: Network connection lost.",
		);
		expect(await readSingleChildRunObservation(context, ref)).toEqual({
			summary: null,
			readAvailable: false,
		});
	});

	it("does not infer missing workstation events during a mapping outage, but preserves a primary terminal receipt", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const ref = {
			organizationId: ORG_ID,
			tediId: TEDI_ID,
			runId: CHILD_RUN_ID,
		};
		const mapping = vi
			.spyOn(chatDispatchQueries, "getChatDispatchMappingByIdempotencyKey")
			.mockRejectedValue(
				new Error(
					"D1_ERROR: Failed to parse body as JSON, got: Error: Network connection lost.",
				),
			);
		try {
			expect(await readSingleChildRunObservation(context, ref)).toEqual({
				summary: null,
				readAvailable: false,
			});
			await db.seed(pgTables.tediRuntimeEvents, [
				childRuntimeEvent({
					id: "primary-failed",
					createdAt: "2026-06-06T08:02:00.000Z",
					kind: "run.failed",
					runId: CHILD_RUN_ID,
					tediId: TEDI_ID,
				}),
			]);
			expect(await readSingleChildRunObservation(context, ref)).toMatchObject({
				summary: { childRunStatus: "failed" },
				readAvailable: true,
			});
		} finally {
			mapping.mockRestore();
		}
		await db.pg.delete(pgTables.tediRuntimeEvents);
		expect(await readSingleChildRunObservation(context, ref)).toEqual({
			summary: null,
			readAvailable: true,
		});
	});
});

describe("explicitDelegationNeedsEmbodiedSurface (native-vs-workstation gate)", () => {
	it("defaults to NATIVE when no embodiment signal is present", () => {
		// A plain operator delegation ("report git HEAD", a remote-MCP read) carries
		// only `source`/`operator` metadata — no embodied need. Must stay native.
		expect(explicitDelegationNeedsEmbodiedSurface(undefined)).toBe(false);
		expect(explicitDelegationNeedsEmbodiedSurface(null)).toBe(false);
		expect(
			explicitDelegationNeedsEmbodiedSurface({
				source: "os.home",
				operator: { id: "u1", email: "operator@example.com" },
			}),
		).toBe(false);
	});

	it("requires the embodied surface when the caller stamps an explicit signal", () => {
		expect(
			explicitDelegationNeedsEmbodiedSurface({ needsEmbodiedSurface: true }),
		).toBe(true);
		expect(
			explicitDelegationNeedsEmbodiedSurface({ requireWorkstation: true }),
		).toBe(true);
		// Mirrors the kernel route vocabulary verbatim.
		expect(
			explicitDelegationNeedsEmbodiedSurface({ effortClass: "embodied" }),
		).toBe(true);
	});

	it("treats non-embodied effort classes as native", () => {
		for (const effortClass of ["single_read", "multi_hop_read", "fan_out"]) {
			expect(explicitDelegationNeedsEmbodiedSurface({ effortClass })).toBe(
				false,
			);
		}
	});

	it("ignores truthy-but-not-true and malformed signals (fail to native)", () => {
		// Only a strict boolean `true` flips the gate — a string "true" or a
		// non-object metadata must not accidentally lease a workstation.
		expect(
			explicitDelegationNeedsEmbodiedSurface({ needsEmbodiedSurface: "true" }),
		).toBe(false);
		expect(
			explicitDelegationNeedsEmbodiedSurface({ requireWorkstation: 1 }),
		).toBe(false);
		expect(explicitDelegationNeedsEmbodiedSurface("embodied")).toBe(false);
		expect(
			explicitDelegationNeedsEmbodiedSurface([{ effortClass: "embodied" }]),
		).toBe(false);
	});
});

describe("buildFanoutChildNodes", () => {
	it("upgrades a live slot from D1 terminal evidence and includes it only once", () => {
		const terminalByRunId = new Map<
			string,
			"completed" | "failed" | "canceled"
		>([["tedi-cto:fanout:child-1", "completed"]]);
		const nodes = buildFanoutChildNodes({
			homeRunId: "home-run-1",
			conversationId: "home:main",
			delegatedTediId: "tedi-cto",
			liveSlots: [
				{
					id: "parent-run-1:fanout:tedi-cto:fanout:child-1",
					childRunId: "tedi-cto:fanout:child-1",
					ownerTediId: "tedi-cto",
					ownerSlug: "cto",
					ownerLabel: "Task A",
					objective: "Do task A",
					status: "queued",
					dispatchedAt: "2026-06-22T10:00:00Z",
				},
			],
			terminalByRunId,
		});
		expect(nodes).toHaveLength(1);
		expect(nodes[0]?.status).toBe("completed");
		expect(nodes[0]?.active).toBe(false);
	});

	it("includes terminal runs not in live slots (already cleared from DO)", () => {
		const terminalByRunId = new Map<
			string,
			"completed" | "failed" | "canceled"
		>([
			["tedi-cto:fanout:child-done-1", "completed"],
			["tedi-cto:fanout:child-done-2", "failed"],
		]);
		const nodes = buildFanoutChildNodes({
			homeRunId: "home-run-1",
			conversationId: "home:main",
			delegatedTediId: "tedi-cto",
			liveSlots: [],
			terminalByRunId,
		});
		expect(nodes).toHaveLength(2);
		const done = nodes.find(
			(n) => n.childRunId === "tedi-cto:fanout:child-done-1",
		);
		const failed = nodes.find(
			(n) => n.childRunId === "tedi-cto:fanout:child-done-2",
		);
		expect(done?.status).toBe("completed");
		expect(failed?.status).toBe("failed");
	});
});

describe("augmentTreeWithFanoutChildren", () => {
	it("returns the base tree unchanged when delegation node is terminal", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const tree = {
			organizationId: ORG_ID,
			conversationId: "home:main",
			nodes: [
				{
					id: "child:tedi-cto:child-run-1",
					homeRunId: "home-run-1",
					conversationId: "home:main",
					delegatedTediId: "tedi-cto",
					childRunId: "child-run-1",
					parentRunId: null,
					label: "cto",
					status: "completed" as const,
					active: false,
					depth: 0,
					updatedAt: null,
					children: [],
				},
			],
			activeNodeId: null,
			updatedAt: null,
		};
		const result = await augmentTreeWithFanoutChildren(context, tree, []);
		// Terminal node → not augmented → tree unchanged
		expect(result).toBe(tree);
	});

	it("omits approvalMirrors when the rebuildable approval projection read fails", async () => {
		const db = await createKernelRuntimeDb();
		await db.seed(pgTables.kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "home-approval-projection-failure",
				organizationId: ORG_ID,
				conversationId: "home:approval-projection-failure",
				status: "running",
				createdAt: "2026-07-22T19:00:00.000Z",
				updatedAt: "2026-07-22T19:00:00.000Z",
			}),
		]);

		db.controls.approvalMirrorSelectError = new Error("D1 unavailable");
		const result = await createKernelRuntimeClient(
			createContext(db),
		).readRunSet({
			conversationId: "home:approval-projection-failure",
		});

		expect(result.runSet.runs).toHaveLength(1);
		expect(result.runSet).not.toHaveProperty("approvalMirrors");
	});
});
