import { kernelRuntimeRuns } from "@tedix/db/schema-pg/tables/kernel";
import { tediRuntimeEvents } from "@tedix/db/schema-pg/tables/tedis";
import "./__tests__/kernel-runtime-work-mocks";
import { describe, expect, it, vi } from "vite-plus/test";
import * as chatDispatchQueries from "@tedix/db/queries/chat-dispatch";
import { buildFanoutChildNodes } from "./kernel/child-run-tree";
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

describe("child-run preview", () => {
	const project = kernelRuntimeTestHooks.childRunPreviewFromEventsForTest;

	function toolCompletedRow(payload: Record<string, unknown>) {
		return childRuntimeEvent({
			createdAt: "2026-06-18T00:00:01.000Z",
			id: "child-tool-completed",
			kind: "tool.completed",
			payload,
			runId: "child-run-1",
			tediId: "tedi-cto",
		});
	}

	it("prefers the child's prose final message over a structured tool.completed payload", () => {
		const prose = "Ran the suite — see results.";
		expect(
			project([toolCompletedRow({ data: { passed: 12, failed: 1 } })], prose),
		).toBe(prose);
	});

	it("unwraps a fenced JSON final message into the canonical envelope", () => {
		const obj = { ok: true, count: 3 };
		const content = `\`\`\`json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
		expect(project([], content)).toBe(
			`Raw result: \`\`\`json\n${JSON.stringify(obj)}\n\`\`\``,
		);
	});

	it("keeps malformed JSON in the final message as text", () => {
		const broken = '{"steps": [{"label": "Draft RFC"';
		expect(project([], broken)).toBe(broken);
	});

	const toolError = {
		...toolCompletedRow({
			result:
				"Execution error: POST https://runtime.example/v1/run timed out after 30000ms",
		}),
		createdAt: "2026-06-18T00:00:02.000Z",
		id: "child-tool-error",
	};

	it("uses an earlier JSON tool result when the newest tool failed and there is no final message", () => {
		const result = '{"results":[{"id":"fact-1"}]}';
		expect(project([toolError, toolCompletedRow({ result })], null)).toBe(
			`Raw result: \`\`\`json\n${result}\n\`\`\``,
		);
	});

	it("redacts the endpoint when a tool error is the only preview", () => {
		const preview = project([toolError], null);
		expect(preview).toMatch(/^Tool step errored:.*timed out/);
		expect(preview).not.toContain("runtime.example");
	});
});

describe("readSingleChildRunSummary", () => {
	const TEDI_ID = "tedi-cto";
	const CHILD_RUN_ID = "child-run-1";

	it("redacts raw Cloudflare HTTP details from a failed run's preview", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const RUN_ID = "child-run-cf-error";
		await db.seed(tediRuntimeEvents, [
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
		expect(summary).toMatchObject({
			childRunStatus: "failed",
			childRunPreview: "Agent unreachable",
		});
	});

	it("shows a completed run with a structured tool result and no final message", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		const RUN_ID = "child-run-tool-only";
		const structuredData = { answer: 42 };
		await db.seed(tediRuntimeEvents, [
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
				payload: { data: structuredData },
				runId: RUN_ID,
				tediId: TEDI_ID,
			}),
		]);
		const summary = await readSingleChildRunSummary(context, {
			tediId: TEDI_ID,
			runId: RUN_ID,
		});
		expect(summary).toMatchObject({
			childRunStatus: "completed",
			childRunPreview: `Raw result: \`\`\`json\n${JSON.stringify(structuredData)}\n\`\`\``,
		});
	});

	it("keeps a workstation subprocess artifact non-terminal when run.completed is missing", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db);
		await db.seed(tediRuntimeEvents, [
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
			childRunTerminalAt: null,
			childRunTerminalEventKind: null,
		});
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
			await db.seed(tediRuntimeEvents, [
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
	});
});

describe("explicitDelegationNeedsEmbodiedSurface", () => {
	it("keeps read-only delegation native even when workstation flags are truthy non-booleans", () => {
		expect(
			explicitDelegationNeedsEmbodiedSurface({
				effortClass: "single_read",
				needsEmbodiedSurface: "true",
				requireWorkstation: 1,
			}),
		).toBe(false);
	});

	it("allows the caller to opt into a workstation through the effort class", () => {
		expect(
			explicitDelegationNeedsEmbodiedSurface({ effortClass: "embodied" }),
		).toBe(true);
	});
});

describe("buildFanoutChildNodes", () => {
	it("deduplicates a queued DO slot against D1 and retains terminal runs cleared from the DO", () => {
		const liveRun = "tedi-cto:fanout:child-1";
		const clearedRun = "tedi-cto:fanout:child-2";
		const nodes = buildFanoutChildNodes({
			homeRunId: "home-run-1",
			conversationId: "home:main",
			delegatedTediId: "tedi-cto",
			liveSlots: [
				{
					id: "parent-run-1:fanout:tedi-cto:fanout:child-1",
					childRunId: liveRun,
					ownerTediId: "tedi-cto",
					ownerSlug: "cto",
					ownerLabel: "Task A",
					objective: "Do task A",
					status: "queued",
					dispatchedAt: "2026-06-22T10:00:00Z",
				},
			],
			terminalByRunId: new Map([
				[liveRun, "completed"],
				[clearedRun, "failed"],
			]),
		});
		expect(nodes).toHaveLength(2);
		expect(nodes.find((node) => node.childRunId === liveRun)).toMatchObject({
			status: "completed",
			active: false,
		});
		expect(nodes.find((node) => node.childRunId === clearedRun)).toMatchObject({
			status: "failed",
			active: false,
		});
	});

	it("keeps a finished helper finished behind a busy one, and never queued when the read fails", async () => {
		const TEDI_ID = "tedi-cto";
		const finishedRun = `${TEDI_ID}:fanout:finished`;
		const clearedRun = `${TEDI_ID}:fanout:cleared`;
		const busyRun = `${TEDI_ID}:fanout:busy`;
		const db = await createKernelRuntimeDb();
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "home-fanout",
				organizationId: ORG_ID,
				conversationId: "home:fanout",
				status: "running",
				delegatedTediId: TEDI_ID,
				childRunId: "tedi-cto:mcp:home-fanout",
				metadata: { delegatedTediSlug: "cto", childRunStatus: "running" },
				createdAt: "2026-07-18T10:00:00.000Z",
			}),
		]);
		await db.seed(tediRuntimeEvents, [
			...[finishedRun, clearedRun].flatMap((runId) => [
				childRuntimeEvent({
					createdAt: "2026-07-18T10:01:00.000Z",
					id: `${runId}:message`,
					kind: "message.completed",
					payload: { role: "assistant", content: "Task done." },
					runId,
					tediId: TEDI_ID,
				}),
				childRuntimeEvent({
					createdAt: "2026-07-18T10:01:01.000Z",
					id: `${runId}:completed`,
					kind: "run.completed",
					runId,
					tediId: TEDI_ID,
				}),
			]),
			...Array.from({ length: 201 }, (_, index) =>
				childRuntimeEvent({
					createdAt: new Date(
						Date.UTC(2026, 6, 18, 10, 2, index),
					).toISOString(),
					id: `${busyRun}:${index}`,
					kind: "tool.completed",
					runId: busyRun,
					tediId: TEDI_ID,
				}),
			),
		]);
		const slots = [finishedRun, busyRun].map((childRunId) => ({
			id: `tedi-cto:mcp:home-fanout:fanout:${childRunId}`,
			childRunId,
			ownerTediId: TEDI_ID,
			ownerSlug: "cto",
			ownerLabel: childRunId,
			objective: "Do the task",
			status: "queued",
			dispatchedAt: "2026-07-18T10:00:30.000Z",
		}));
		const client = createKernelRuntimeClient(
			createContext(db, {
				env: {
					TEDI_SERVICE: {
						fetch: async () => Response.json({ ok: true, slots }),
					},
				},
			}),
		);
		const readHelpers = async () => {
			const { tree } = await client.readChildRunTree({
				conversationId: "home:fanout",
			});
			return Object.fromEntries(
				tree.nodes[0]?.children.map((child) => [
					child.childRunId,
					[child.status, child.active],
				]) ?? [],
			);
		};

		expect(await readHelpers()).toEqual({
			[finishedRun]: ["completed", false],
			[clearedRun]: ["completed", false],
			[busyRun]: ["queued", true],
		});

		db.controls.childRuntimeSelectError = new Error("read failed");
		expect(await readHelpers()).toEqual({
			[finishedRun]: ["unknown", false],
			[busyRun]: ["unknown", false],
		});
	});
});

describe("readRunSet", () => {
	it("omits approvalMirrors when the rebuildable approval projection read fails", async () => {
		const db = await createKernelRuntimeDb();
		await db.seed(kernelRuntimeRuns, [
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
