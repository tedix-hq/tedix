import type { RuntimeInferenceOrigin } from "../../src/runtime-inference-origin";
import { env } from "cloudflare:workers";
import {
	abortAllDurableObjects,
	runInDurableObject,
	runDurableObjectAlarm,
} from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vite-plus/test";
import type { SessionMessage } from "agents/sessions";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import {
	APPROVAL_TEST_COMMAND,
	type ConversationStats,
	type PiConversationFixture,
} from "./conversation-fixture";
import {
	assertAiRequestSize,
	AiRequestTooLargeError,
} from "../../src/ai-request-guard";
import { parseFacetStreamFrames } from "../../src/facet-stream-frames";
import { CONVERSATION_TURN_DEADLINE_MESSAGE } from "../../src/runtime-error-settlement";
import {
	TOOL_FREE_RESULT_LIMIT,
	TOOL_FREE_RESULT_PREFIX,
} from "../../src/tool-free-result-cache";
import { toolFreeStats, type ToolFreeStats } from "./tool-free-fixtures";
import type { PiJudgeFixture, PiSynthesisFixture } from "./worker";

const bindings = env as unknown as {
	PI_JUDGE: DurableObjectNamespace<PiJudgeFixture>;
	PI_SYNTHESIS: DurableObjectNamespace<PiSynthesisFixture>;
};

const fixture = (name: string) =>
	getAgentByName(
		(
			env as unknown as {
				PI_CONVERSATION: DurableObjectNamespace<PiConversationFixture>;
			}
		).PI_CONVERSATION,
		name,
	);
async function inspect(agent: Awaited<ReturnType<typeof fixture>>) {
	return JSON.parse(await agent.inspectFixture()) as {
		stats: ConversationStats;
		settingsErrors: string[];
	};
}
async function waitForApproval(agent: Awaited<ReturnType<typeof fixture>>) {
	for (let n = 0; n < 100; n++) {
		const pending = await agent.pendingToolApprovals();
		if (pending[0]) return pending[0];
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("durable approval never paused");
}
describe("Production ConversationFacet on native Pi", () => {
	it("replies to a fresh-history first turn before any model was configured", async () => {
		const agent = await fixture(crypto.randomUUID());
		const result = await agent.turn("poppy-first", {
			freshHistory: true,
			maxSteps: 1,
		});
		expect(result.result.assistantText).toContain("owned answer");
		const { stats, settingsErrors } = await inspect(agent);
		expect(stats.requests).toBe(1);
		expect(settingsErrors).toEqual([]);
	});
	it("resumes a due native sleeper while another task is still running", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.turn("concurrent-wake-bootstrap");
		const until = Date.now() + 3_000;
		await agent.beginConcurrentWakeProbe(until);
		let alarm: Promise<boolean> | undefined;
		try {
			await expect
				.poll(() => agent.concurrentWakeSnapshot())
				.toEqual({ active: "running", sleeping: "sleeping", resumptions: 0 });
			expect(Date.now()).toBeLessThan(until);
			alarm = runDurableObjectAlarm(agent);
			await expect
				.poll(() => agent.concurrentWakeSnapshot(), { timeout: 8_000 })
				.toEqual({ active: "running", sleeping: "terminal", resumptions: 1 });
			expect(Date.now()).toBeGreaterThanOrEqual(until);
			expect((await inspect(agent)).stats).toMatchObject({
				requests: 1,
				reservations: 1,
				receipts: 1,
				effects: 0,
			});
		} finally {
			alarm ??= runDurableObjectAlarm(agent);
			await agent.finishConcurrentWakeProbe();
			await alarm;
		}
		expect(await alarm).toBe(true);
		expect(await agent.concurrentWakeSnapshot()).toEqual({
			active: "terminal",
			sleeping: "terminal",
			resumptions: 1,
		});
	});
	it("records native phase and request spans without changing governed settlement", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.turn("private-trace-input");
		const spans = await agent.nativeTraceSpans();
		expect(spans).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "pi.durable.submit" }),
				expect.objectContaining({
					name: "pi.durable.phase",
					attributes: expect.objectContaining({ "task.name": "pi.generation" }),
				}),
				expect.objectContaining({ name: "pi.ai.request" }),
			]),
		);
		expect(JSON.stringify(spans)).not.toContain("private-trace-input");
		expect((await inspect(agent)).stats).toMatchObject({
			requests: 1,
			reservations: 1,
			receipts: 1,
		});
	});
	it("refreshes native compaction thresholds between admitted warm-facet turns", async () => {
		const agent = await fixture(crypto.randomUUID());
		const largeModel = "azure-openai/gpt-6.1-sol";
		await agent.turn("large-settings", { modelRef: largeModel });
		expect((await agent.nativeCompactionSettings()).reserveTokens).toBe(40_800);
		await agent.setup("tool");
		const running = agent.turn("active-settings", {
			modelRef: largeModel,
			approval: true,
		});
		const approval = await waitForApproval(agent);
		const queued = agent.turn("small-settings");
		try {
			expect((await agent.nativeCompactionSettings()).reserveTokens).toBe(
				40_800,
			);
		} finally {
			await agent.resolveToolApproval({
				userId: "fixture-user",
				approvalId: approval.approvalId,
				approved: false,
			});
			await Promise.all([running, queued]);
		}
		expect((await agent.nativeCompactionSettings()).reserveTokens).toBe(30_000);
		await agent.turn("large-settings-again", { modelRef: largeModel });
		expect((await agent.nativeCompactionSettings()).reserveTokens).toBe(40_800);
	});
	it("returns only its owned durable answer after eviction and duplicate input", async () => {
		const name = crypto.randomUUID();
		const agent = await fixture(name);
		const first = await agent.turn("first");
		await agent.turn("second");
		await abortAllDurableObjects();
		const restart = await fixture(name);
		expect(await restart.turn("first")).toEqual(first);
		expect((await inspect(restart)).stats).toMatchObject({
			requests: 2,
			reservations: 2,
			receipts: 2,
			effects: 0,
		});
	});
	// Every facet shares its isolate's memory, so settling a turn in a long
	// conversation must not load the whole transcript (13baf3b5).
	it("settles turns by reading only the owned answer, not the transcript", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.turn("first");
		const second = await agent.turn("second");
		expect(second.result.assistantText).toContain("owned answer");
		expect(await agent.transcriptReads()).toBe(0);
	});
	it("records the provider and model on each Pi step receipt", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.turn("identity");
		const [step] = ((await inspect(agent)).stats.modelSteps ?? []) as Array<{
			provider: unknown;
			model: unknown;
			usage: { cacheReadTokens: unknown; cacheWriteTokens: unknown };
			autoRouter?: unknown;
		}>;
		// The turn's real selection, not Pi's stable `tedix/selected` catalog entry.
		expect(step?.provider).toBe("workers-ai");
		expect(step?.model).toBe("@cf/test");
		expect(step?.usage.cacheReadTokens).toEqual(expect.any(Number));
		expect(step?.usage.cacheWriteTokens).toEqual(expect.any(Number));
		// The Auto Router's concrete choice reaches the receipt from the finish part.
		expect(step?.autoRouter).toEqual({
			routedModel: "@cf/routed-test",
			routingReason: "fixture-route",
			routingDecisionId: "decision-1",
			requestId: null,
		});
	});
	it("keeps the tools-off answer at the configured ceiling, including in the stream", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("tool");
		await agent.enableFacetTool();
		const turn = await agent.turn("ceiling", { maxSteps: 1 });
		expect(turn.result.stopReason).toBe("step_ceiling");
		expect(turn.result.assistantText).toContain("Partial results above");
		expect(turn.result.assistantText).toContain("owned answer 1");
		expect((await inspect(agent)).stats).toMatchObject({
			requests: 1,
			effects: 0,
			reservations: 1,
			receipts: 1,
			toolChoices: [{ type: "none" }],
		});

		// Padded provider text must match the normalized answer without another request.
		await agent.setup("padded");
		const stream = await agent.streamTurn("next-ceiling", false, 1);
		const { frames } = parseFacetStreamFrames(
			await new Response(stream).text(),
		);
		expect(frames.at(-1)).toMatchObject({
			kind: "done",
			stopReason: "step_ceiling",
			budgetName: "step_ceiling",
			text: expect.stringMatching(
				/owned answer 2[\s\S]*raise the tedi's per-turn step limit/,
			),
		});
		expect((await inspect(agent)).stats.requests).toBe(2);
	});
	it.each(["empty", "truncated"] as const)(
		"retains the salvage report when the tools-off response is %s",
		async (mode) => {
			const agent = await fixture(crypto.randomUUID());
			await agent.setup(mode);
			const turn = await agent.turn("salvage", { maxSteps: 1 });
			expect(turn.result.assistantText).toContain("owned answer 2");
			expect((await inspect(agent)).stats).toMatchObject({
				requests: 2,
				reservations: 2,
				receipts: 2,
				effects: 0,
			});
		},
	);
	it("continues an unexplained empty stop once with tools on, without a ceiling", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("empty");
		const turn = await agent.turn("continue-empty", {});
		expect(turn.result.assistantText).toContain("owned answer 2");
		expect(turn.result.stopReason).toBeUndefined();
		const stats = (await inspect(agent)).stats;
		expect(stats.requests).toBe(2);
		// The continuation is not a forced tools-off report.
		expect(stats.toolChoices.at(-1)).not.toEqual({ type: "none" });
	});
	it("closes a spent delegated tool budget with one tool-free answer and no extra effect, including replay", async () => {
		const name = crypto.randomUUID();
		const agent = await fixture(name);
		await agent.setup("tool");
		await agent.enableFacetTool();
		const input = {
			delegationBudget: { maxToolCalls: 1, deadlineAt: Date.now() + 300000 },
		};
		const turn = await agent.turn("delegated-limit", input);
		expect(turn.result.stopReason).toBe("delegation_budget");
		expect(turn.result.budgetName).toBe("delegation_tool_calls");
		expect(turn.result.assistantText).toContain(
			"tool-call budget reached (1/1)",
		);
		expect(turn.result.assistantText).toContain("allow more tool calls");
		// The closing report is the only extra inference, and it can call no tool.
		const stats = (await inspect(agent)).stats;
		expect(stats).toMatchObject({ requests: 2, effects: 1, receipts: 2 });
		expect(stats.toolChoices.at(-1)).toEqual({ type: "none" });
		await abortAllDurableObjects();
		const restart = await fixture(name);
		expect(await restart.turn("delegated-limit", input)).toEqual(turn);
		expect((await inspect(restart)).stats.requests).toBe(2);
	});
	it("warns a long turn near its end and keeps its answer when the time runs out as it finishes", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("late-settle");
		const deadlineAt = Date.now() + 2_000;
		const turn = await agent.turn("long-finished", {
			delegationBudget: {
				deadlineAt,
				closing: { noticeAt: Date.now() - 1, until: deadlineAt + 30_000 },
			},
		});
		expect(Date.now()).toBeGreaterThanOrEqual(deadlineAt);
		expect(turn.result.assistantText).toBe("owned answer 1");
		expect(turn.result.stopReason).toBeUndefined();
		const { stats } = await inspect(agent);
		expect(stats.requests).toBe(1);
		expect(JSON.stringify((stats.prompts[0] as unknown[]).at(-1))).toContain(
			"Commit the work that is ready",
		);
	});
	it("ends a long turn that ran out of time with one tool-free report", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("hung-tool");
		await agent.enableFacetTool();
		const deadlineAt = Date.now() + 1_500;
		const turn = await agent.turn("long-expired", {
			delegationBudget: {
				deadlineAt,
				closing: { noticeAt: deadlineAt, until: deadlineAt + 30_000 },
			},
		});
		expect(turn.result).toMatchObject({
			stopReason: "delegation_budget",
			budgetName: "turn_time_limit",
		});
		expect(turn.result.assistantText).toMatch(
			/^owned answer 2\n\n\[Turn stopped early: the turn's time limit was reached/,
		);
		const { stats } = await inspect(agent);
		expect(stats).toMatchObject({ requests: 2, effects: 1 });
		expect(stats.toolChoices.at(-1)).toEqual({ type: "none" });
	});
	it("continues a turn after a restart cut off a tool call, without sending the call again", async () => {
		const name = crypto.randomUUID();
		const agent = await fixture(name);
		await agent.setup("hung-tool");
		await agent.enableFacetTool();
		const deadlineAt = Date.now() + 60_000;
		const input = {
			delegationBudget: {
				deadlineAt,
				closing: { noticeAt: deadlineAt, until: deadlineAt + 30_000 },
			},
		};
		const cut = agent.turn("long-restart", input).catch(() => undefined);
		await expect.poll(async () => (await inspect(agent)).stats.effects).toBe(1);
		await abortAllDurableObjects();
		await cut;
		const restarted = await fixture(name);
		const turn = await restarted.turn("long-restart", input);
		expect(turn.result.assistantText).toBe("owned answer 2");
		const { stats } = await inspect(restarted);
		expect(stats).toMatchObject({ requests: 2, effects: 1 });
		expect(JSON.stringify(stats.prompts.at(-1))).toContain(
			"it was not sent again",
		);
	});
	it("returns a terminal partial receipt without inference after the delegated deadline", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("tool");
		const turn = await agent.turn("expired-delegation", {
			delegationBudget: { maxToolCalls: 8, deadlineAt: Date.now() - 1 },
		});
		expect(turn.result.stopReason).toBe("delegation_budget");
		expect(turn.result.assistantText).toContain(
			"delegated wall-clock deadline reached",
		);
		expect((await inspect(agent)).stats.requests).toBe(0);
	});
	it("returns the blocked command to a chatless caller without another model round", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("tool");
		const turn = await agent.turn("chatless-command", {
			approvalCommand: true,
		});
		expect(turn.result.assistantText).toBe(
			`Command "${APPROVAL_TEST_COMMAND}" needs human approval and was not run.`,
		);
		expect(await agent.pendingToolApprovals()).toEqual([]);
		expect((await inspect(agent)).stats).toMatchObject({
			requests: 1,
			effects: 0,
			reservations: 1,
			receipts: 1,
		});
	});
	it("pauses before effects and resumes the approval stream with exactly one native tool effect", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("tool");
		const running = agent.turn("approved", { approval: true });
		const approval = await waitForApproval(agent);
		expect((await inspect(agent)).stats.effects).toBe(0);
		const stream = await agent.resumeConfiguredConversationTurn("approved");
		expect(stream).not.toBeNull();
		const frames = stream ? new Response(stream).text() : Promise.resolve("");
		await agent.resolveToolApproval({
			userId: "fixture-user",
			approvalId: approval.approvalId,
			approved: true,
		});
		const answer = await running;
		expect(answer.result.assistantText).toContain("owned answer");
		const wire = await frames;
		expect(wire).toContain("data-pi-snapshot");
		expect(wire).toContain("tool-approval-request");
		expect(parseFacetStreamFrames(wire).frames.at(-1)).toMatchObject({
			kind: "done",
			text: answer.result.assistantText,
		});
		expect((await inspect(agent)).stats).toMatchObject({
			requests: 2,
			effects: 1,
			reservations: 2,
			receipts: 2,
		});
	});
	it("rejected approval cannot dispatch an effect", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("tool");
		const running = agent.turn("rejected", { approval: true });
		const approval = await waitForApproval(agent);
		await agent.resolveToolApproval({
			userId: "fixture-user",
			approvalId: approval.approvalId,
			approved: false,
		});
		await running;
		expect((await inspect(agent)).stats.effects).toBe(0);
	});
	it("a pending approval makes no periodic core store reads and a decision wakes it", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("tool");
		const running = agent.turn("quiet-approval", { approval: true });
		const approval = await waitForApproval(agent);
		await expect
			.poll(async () =>
				(
					await agent.inspectRecovery("fixture-session", "quiet-approval")
				).tasks.some(
					(task) =>
						task.kind === "tedix.tool-approval" && task.view === "sleeping",
				),
			)
			.toBe(true);
		const reads = await runInDurableObject(agent, async (instance) => {
			// Every wait pass opens its own core store from this connection string.
			const { env } = instance as unknown as { env: CoreStoreEnv };
			const url = env.CORE_DATABASE_URL;
			let count = 0;
			Object.defineProperty(env, "CORE_DATABASE_URL", {
				configurable: true,
				get: () => {
					count++;
					return url;
				},
			});
			await new Promise((resolve) => setTimeout(resolve, 2500));
			Object.defineProperty(env, "CORE_DATABASE_URL", {
				configurable: true,
				enumerable: true,
				writable: true,
				value: url,
			});
			return count;
		});
		expect(reads).toBe(0);
		await agent.resolveToolApproval({
			userId: "fixture-user",
			approvalId: approval.approvalId,
			approved: true,
		});
		expect((await running).result.assistantText).toContain("owned answer");
		expect((await inspect(agent)).stats.effects).toBe(1);
	});
	it("an unanswered approval expires without dispatching the effect", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("tool");
		const runId = "expiring-approval";
		const approvalId = `${runId}:fixture-call:${runId}`;
		await runInDurableObject(agent, (_instance, state) =>
			state.storage.put(`pi-tool-approval:${approvalId}`, {
				approvalId,
				runId,
				toolCallId: `fixture-call:${runId}`,
				toolName: "fixture_effect",
				status: "pending",
				expiresAt: Date.now() + 1500,
			}),
		);
		await agent.turn(runId, { approval: true });
		expect((await inspect(agent)).stats.effects).toBe(0);
	});
	it("stopping the turn cancels a pending approval", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("tool");
		const runId = "cancelled-approval";
		const running = agent.turn(runId, { approval: true }).catch(String);
		await waitForApproval(agent);
		await agent.stopConversationTurn(runId);
		expect(await running).toMatch(/aborted/);
		expect((await inspect(agent)).stats.effects).toBe(0);
	});
	it("steers the next model request and stops that running turn", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("tool");
		const runId = "steered-turn";
		const running = agent.turn(runId, { approval: true }).catch(String);
		try {
			const approval = await waitForApproval(agent);
			for (const content of [
				"Use the revised title.",
				"Keep the original subtitle.",
			]) {
				const messages = await agent.controlRunSteering({
					action: "enqueue",
					runId,
					sessionKey: "fixture-session",
					id: crypto.randomUUID(),
					content,
				});
				expect(messages.at(-1)?.status).toBe("queued");
			}
			await agent.setup("stall");
			await agent.resolveToolApproval({
				userId: "fixture-user",
				approvalId: approval.approvalId,
				approved: true,
			});
			await agent.waitForStalledRequest();
			const nextPrompt = JSON.stringify(
				(await inspect(agent)).stats.prompts[1],
			);
			expect(nextPrompt).toContain("Use the revised title.");
			expect(nextPrompt).toContain("Keep the original subtitle.");
			expect(await agent.storedSteeringKeys()).toEqual([
				`run-steering:${runId}`,
			]);
		} finally {
			await agent.stopConversationTurn(runId);
		}
		expect(await running).toMatch(/aborted/);
		expect(await agent.storedSteeringKeys()).toEqual([]);
		expect((await inspect(agent)).stats.requests).toBe(2);
	});
	it("cancellation fences inference and cannot produce a successful answer", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("stall");
		const running = agent.turn("cancelled").catch(String);
		await agent.waitForStalledRequest();
		await agent.cancelFixture();
		expect(await running).toMatch(/aborted|cancelled/);
		expect((await inspect(agent)).stats.requests).toBe(1);
	});
	it("aborts a stalled turn across RPC and does not replay its timed-out submission", async () => {
		const agent = await fixture(crypto.randomUUID());
		await agent.setup("stall");
		const running = agent
			.turn("expired-turn", {}, Date.now() + 2_000)
			.catch(String);
		await Promise.race([
			agent.waitForStalledRequest(),
			running.then((outcome) => {
				throw new Error(`Turn settled before reaching the stall: ${outcome}`);
			}),
		]);
		expect(await running).toContain(CONVERSATION_TURN_DEADLINE_MESSAGE);
		expect(await agent.turn("expired-turn").catch(String)).toContain(
			CONVERSATION_TURN_DEADLINE_MESSAGE,
		);
		await agent.setup("text");
		expect((await agent.turn("next-turn")).result.assistantText).toContain(
			"owned answer",
		);
		expect((await inspect(agent)).stats.requests).toBe(2);
	});
});

it("native compaction preserves the protected head, whole boundary tool group and repeated last20 context", async () => {
	const agent = await fixture(crypto.randomUUID());
	await agent.setup("tool");
	await agent.enableFacetTool();
	await agent.turn("head");
	await agent.setup("text");
	await agent.seedCompactionEntries(32, 0, true);
	expect(await agent.seedReadEvidenceFixture()).toBe(true);
	await agent.compactFixture();
	expect(JSON.parse(await agent.staleReadEvidenceFixture())).toMatchObject({
		ok: false,
	});
	await agent.turn("after-first");
	const first = JSON.stringify((await inspect(agent)).stats.prompts.at(-1));
	expect(first).toContain("input head");
	expect(first).toContain("fixture-call:head");
	expect(first).toContain("retained-row-10:");
	// The tool call and result replace rows 11 and 12 in this fixture.
	expect(first.split("boundary-call").length - 1).toBe(2);
	for (let index = 13; index < 32; index++)
		expect(first.split(`retained-row-${index}:`).length - 1).toBe(1);
	const summary = await agent.summaryFixture();
	expect(summary).not.toMatch(
		/input head|fixture-call:head|boundary-call|retained-row-(10|31):/,
	);
	await agent.seedCompactionEntries(32, 32);
	await agent.compactFixture();
	await agent.turn("after-second");
	const second = JSON.stringify((await inspect(agent)).stats.prompts.at(-1));
	expect(second).toContain("input head");
	expect(second).toContain("fixture-call:head");
	for (let index = 44; index < 64; index++)
		expect(second.split(`retained-row-${index}:`).length - 1).toBe(1);
	await agent.turn("fresh", { freshHistory: true });
	await agent.seedCompactionEntries(32, 64);
	await agent.compactFixture();
	await agent.turn("after-fresh");
	const fresh = JSON.stringify((await inspect(agent)).stats.prompts.at(-1));
	expect(fresh).not.toContain("input head");
	expect(fresh).not.toContain("fixture-call:head");
	expect(fresh).toContain("input fresh");
});
it("native generation compacts oversized imported history before provider dispatch", async () => {
	const agent = await fixture(crypto.randomUUID());
	await agent.turn("head");
	await agent.seedCompactionEntries(256);
	const result = await agent.turn("after-long-history");
	expect(result.result.assistantText).toContain("owned answer");
	const prompt = JSON.stringify((await inspect(agent)).stats.prompts.at(-1));
	expect(prompt).not.toContain("retained-row-5:");
	expect(prompt).toContain("retained-row-255:");
	expect(prompt).toContain("Fixture retained summary");
});
it("approval survives eviction without a duplicated effect or provider receipt", async () => {
	const name = crypto.randomUUID();
	const agent = await fixture(name);
	await agent.setup("tool");
	const interrupted = agent
		.turn("evicted-approval", { approval: true })
		.catch(String);
	const approval = await waitForApproval(agent);
	await expect
		.poll(async () => {
			const view = await agent.inspectRecovery(
				"fixture-session",
				"evicted-approval",
			);
			return view.tasks.some(
				(task) =>
					task.kind === "tedix.tool-approval" && task.view === "sleeping",
			);
		})
		.toBe(true);
	await abortAllDurableObjects();
	await interrupted;
	const restart = await fixture(name);
	expect((await inspect(restart)).stats.effects).toBe(0);
	await restart.resolveToolApproval({
		userId: "fixture-user",
		approvalId: approval.approvalId,
		approved: true,
	});
	const result = await restart.turn("evicted-approval", { approval: true });
	expect(result.result.assistantText).toContain("owned answer");
	expect(await restart.recoveryKeysFixture("evicted-approval")).toEqual([]);
	expect((await inspect(restart)).stats).toMatchObject({
		requests: 2,
		effects: 1,
		receipts: 2,
	});
});
it("regeneration forks before exact admitted input and keeps authored UI identity", async () => {
	const name = crypto.randomUUID();
	const agent = await fixture(name);
	const original = await agent.turn("branch-original");
	const changed = await agent.regenerate(
		"branch-original",
		"branch-replacement",
	);
	expect(changed.result.assistantText).not.toBe(original.result.assistantText);
	const prompt = JSON.stringify((await inspect(agent)).stats.prompts.at(-1));
	expect(prompt.split("input branch-original").length - 1).toBe(1);
	expect(prompt).not.toContain(original.result.assistantText);
	const history = JSON.parse(await agent.historyJson()) as SessionMessage[];
	expect(history.filter((message) => message.role === "user")).toMatchObject([
		{
			id: "ui:branch-original",
			parts: [{ type: "text", text: "authored branch-original" }],
		},
	]);
	await abortAllDurableObjects();
	expect(JSON.parse(await (await fixture(name)).historyJson())).toEqual(
		history,
	);
});

it("denies a fourth cold resumption of the same unfinished native tool without real progress", async () => {
	const name = crypto.randomUUID();
	let agent = await fixture(name);
	await agent.setup("tool");
	const startTurn = () =>
		agent.turn("recovery-cap", { approval: true }).catch(String);
	let running = startTurn();
	await waitForApproval(agent);
	for (let cold = 1; cold <= 4; cold++) {
		await abortAllDurableObjects();
		await running;
		agent = await fixture(name);
		running = startTurn();
		await expect
			.poll(async () => {
				const { budgets, blocked } = JSON.parse(
					await agent.recoveryFixture(),
				) as {
					budgets: { count: number }[];
					blocked: string | null;
				};
				return cold < 4
					? !blocked && budgets.some((row) => row.count === cold)
					: blocked === "recovery-cap";
			})
			.toBe(true);
	}
	await abortAllDurableObjects();
	await running;
});

it("compacts even a short protected history on provider overflow and retries once", async () => {
	const agent = await fixture(crypto.randomUUID());
	await agent.turn("overflow-head");
	await agent.seedCompactionEntries(12, 0, false, 40_000);
	await agent.setup("overflow");
	const result = await agent.turn("overflow-short");
	expect(result.result.assistantText).toContain("owned answer");
	expect((await inspect(agent)).stats).toMatchObject({
		requests: 3,
		reservations: 3,
		receipts: 3,
	});
	const summary = await agent.summaryFixture();
	expect(summary).toContain("retained-row-");
	expect(summary).not.toContain("retained-row-11:");
});

it("answers a CTO turn after its serialized context hits the request byte ceiling", async () => {
	const agent = await fixture(crypto.randomUUID());
	await agent.turn(
		"CTO scope: review release readiness and preserve the rollout constraints",
	);
	await agent.seedCompactionEntries(32, 0, false, 24_000);
	await agent.setup("request-ceiling");
	const request =
		"CTO: summarize release blockers and name the next verification step";
	const result = await agent.turn(request, {
		modelRef: "azure-openai/gpt-5.6-sol",
	});

	expect(result.result.assistantText).toBe("owned answer 3");
	const { prompts, requests, reservations, receipts } = (await inspect(agent))
		.stats;
	expect({ requests, reservations, receipts }).toEqual({
		requests: 3,
		reservations: 3,
		receipts: 3,
	});
	expect(() =>
		assertAiRequestSize(JSON.stringify({ messages: prompts[1] })),
	).toThrow(AiRequestTooLargeError);
	const reduced = JSON.stringify({ messages: prompts[2] });
	expect(() => assertAiRequestSize(reduced)).not.toThrow();
	expect(reduced).toContain("preserve the rollout constraints");
	expect(reduced).toContain("Fixture retained summary");
	expect(reduced).not.toContain("retained-row-5:");
	expect(reduced).toContain("retained-row-31:");
	expect(reduced).toContain(request);
});

describe("Production tool-free facets on native Pi", () => {
	const synthesis = () =>
		getAgentByName(bindings.PI_SYNTHESIS, crypto.randomUUID());
	it("runs a tool-free evaluation on a fresh facet and refuses to reuse it for another run", async () => {
		const agent = await synthesis();
		const outcome = JSON.parse(await agent.evaluation("evaluation-run"));
		expect(outcome.stats.tools).toEqual([[]]);
		expect(JSON.parse(outcome.artifact.content).manifest.historyMessages).toBe(
			0,
		);
		const reused = JSON.parse(await agent.evaluation("other-evaluation-run"));
		expect(reused.stats.requests).toBe(1);
	});

	it("blocks evaluation inference when recording context fails after the artifact is written", async () => {
		const agent = await synthesis();
		const outcome = JSON.parse(
			await agent.evaluation("evaluation-run", "event"),
		);
		expect(outcome.artifact).toBeDefined();
		expect(outcome.stats.requests, JSON.stringify(outcome)).toBe(0);
		expect(outcome.receipt).toBeUndefined();
	});
	for (const kind of ["judge", "synthesis"] as const) {
		const open = (name: string) =>
			kind === "judge"
				? getAgentByName(bindings.PI_JUDGE, name)
				: getAgentByName(bindings.PI_SYNTHESIS, name);
		it(`${kind} bounds its result cache and replays a pruned admitted turn`, async () => {
			const name = crypto.randomUUID();
			let agent = await open(name);
			await runInDurableObject(agent, async (_facet, { storage }) => {
				storage.kv.put("tool-free:admission", true);
				storage.kv.put("cf_agents_is_facet", true);
				storage.kv.put("cf_agents_facet_name", "tool-free-fixture");
				storage.kv.put("cf_agents_parent_path", []);
			});
			const first = await agent.turn("first");
			const turnCount = TOOL_FREE_RESULT_LIMIT + 2;
			for (let turn = 2; turn <= turnCount; turn++) {
				await agent.turn(`turn-${turn}`);
			}
			const cacheKeys = () =>
				runInDurableObject(agent, async (_facet, { storage }) =>
					Array.from(
						storage.kv.list({ prefix: TOOL_FREE_RESULT_PREFIX }),
						([key]) => key,
					),
				);
			const retained = await cacheKeys();
			expect(retained).toHaveLength(TOOL_FREE_RESULT_LIMIT);
			expect(retained).not.toContain(
				`${TOOL_FREE_RESULT_PREFIX}tedix:${kind}:first`,
			);
			expect(retained).toContain(
				`${TOOL_FREE_RESULT_PREFIX}tedix:${kind}:turn-${turnCount}`,
			);
			await abortAllDurableObjects();
			agent = await open(name);
			expect(await agent.turn("first")).toEqual(first);
			expect(await agent.alteredInput("first", "changed input")).toContain(
				"input identity changed",
			);
			expect(await cacheKeys()).toEqual(retained);
			const requests = await runInDurableObject(
				agent,
				async (_facet, { storage }) => (await toolFreeStats(storage)).requests,
			);
			expect(requests).toBe(turnCount);
		});
		it(
			kind +
				" preserves model pin, tools-off options and exact answers across later turns and eviction",
			async () => {
				const name = crypto.randomUUID();
				let agent = await open(name);
				const first = await agent.turn("first");
				expect(first).toMatchObject({
					assistantText: `${kind}-model:first`,
					modelIdentity: { provider: "workers-ai", model: `@cf/${kind}-model` },
					turnCount: 1,
				});
				const second = await agent.turn("second");
				expect(second).toMatchObject({
					assistantText: `${kind}-model:second`,
					turnCount: 2,
				});
				if (kind === "synthesis")
					expect(second).toHaveProperty("usage.totalTokens", 5);
				await abortAllDurableObjects();
				agent = await open(name);
				expect(await agent.turn("first")).toEqual(first);
				expect(await agent.alteredInput("first", "changed input")).toContain(
					"input changed",
				);
				const view = JSON.parse(await agent.inspectToolFree()) as {
					stats: ToolFreeStats;
					history: SessionMessage[];
				};
				expect(view.stats).toMatchObject({
					requests: 2,
					toolChoices: [{ type: "none" }, { type: "none" }],
					tools: [[], []],
				});
				expect(view.stats.receipts).toHaveLength(2);
				expect(view.stats.receipts).toEqual(view.stats.reservations);
				expect(
					view.history.filter(({ role }) => role === "assistant"),
				).toMatchObject(
					[first, second].map(({ assistantText }) => ({
						parts: [{ type: "text", text: assistantText }],
					})),
				);
			},
		);
	}
});

describe("registered facet admission", () => {
	const selected = (name: string) =>
		getAgentByName(
			(
				env as unknown as {
					PI_ADMISSION_PARENT: DurableObjectNamespace<
						import("./worker").PiAdmissionParentFixture
					>;
				}
			).PI_ADMISSION_PARENT,
			name,
		);
	it("recaptures unselected native origin from its registered parent after eviction", async () => {
		const name = crypto.randomUUID();
		let parent = await selected(name);
		await parent.unselectedTurn("unselected-origin");
		const before = await parent.captureRecoveredOrigin();
		expect(before?.kind).toBe("unselected_native");
		await abortAllDurableObjects();
		parent = await selected(name);
		const recovered = await parent.captureRecoveredOrigin();
		expect(recovered).toEqual(before);
		expect(recovered?.root.owner.objectId).toBe(parent.id.toString());
	});
	it("retains actual original root and selected accepted leaf custody across native turn execution", async () => {
		const parent = await selected(crypto.randomUUID());
		await parent.admittedTurn("private-origin-positive");
		const { origin, stats } = (await parent.privateOriginProbe()) as {
			origin: RuntimeInferenceOrigin;
			stats: ConversationStats;
		};
		if (origin.kind !== "accepted_native")
			throw new Error("Expected accepted native origin");
		expect(origin.root.owner.objectId).toBe(parent.id.toString());
		expect(origin.selected.owner.objectId).not.toBe(origin.root.owner.objectId);
		expect(origin.root.accepted.runId).toBe("private-origin-positive");
		expect(origin.selected.accepted.runId).toBe("private-origin-positive");
		expect(origin.root.generation).toBe(origin.root.accepted.generation);
		expect(origin.selected.generation).toBe(
			origin.selected.accepted.generation,
		);
		expect(origin.selected.path.at(-1)).toEqual({
			className: "ConversationFacet",
			name: "admitted",
		});
		expect(stats.requests).toBeGreaterThan(0);
		expect(JSON.stringify(origin)).not.toContain(
			"input private-origin-positive",
		);
	});
	for (const mutation of [
		"configuration",
		"journal",
		"input",
		"path",
		"owner",
		"generation",
	])
		it(`refuses ${mutation} changed after native capture before scripted provider dispatch`, async () => {
			const parent = await selected(crypto.randomUUID());
			await parent.setOriginMutation(mutation);
			await parent.admittedTurn(`private-origin-${mutation}`);
			const probe = (await parent.privateOriginProbe()) as {
				origin: unknown;
				denial: unknown;
				stats: ConversationStats;
			};
			expect(probe.origin).toBeTruthy();
			expect(probe.denial).toEqual({
				denied: true,
				name: "ProviderDispatchGuardError",
				phase: "before_dispatch",
				providerRequestSent: false,
				scriptedSendsBefore: 0,
			});
			expect(probe.stats.requests).toBe(1);
		});

	it("recovers the original waiting-approval Pi task after private facet eviction without redriving effects", async () => {
		const name = crypto.randomUUID();
		let parent = await selected(name);
		await parent.admittedTurn("approval-bootstrap");
		await parent.beginNativeApproval("approval-original");
		await expect.poll(() => parent.nativeApprovals()).toHaveLength(1);
		const [original] = await parent.nativeApprovals();
		const before = JSON.parse(await parent.admittedInspect()).stats;
		expect(before.effects).toBe(0);
		await parent.scheduleNativeProbe(Date.now() + 1500);
		await abortAllDurableObjects();
		parent = await selected(name);
		await new Promise((resolve) => setTimeout(resolve, 1700));
		await runDurableObjectAlarm(parent);
		expect((await parent.nativeApprovals())[0]?.approvalId).toBe(
			original!.approvalId,
		);
		expect(JSON.parse(await parent.admittedInspect()).stats).toMatchObject({
			requests: before.requests,
			effects: 0,
		});
		await parent.approveNative(original!.approvalId);
		await expect
			.poll(
				async () => JSON.parse(await parent.admittedInspect()).stats.effects,
			)
			.toBe(1);
	});
	it("dispatches a parked private Pi wake through the native root alarm", async () => {
		const name = crypto.randomUUID();
		let parent = await selected(name);
		await parent.admittedTurn("before-wake");
		const address = await parent.scheduleNativeTurn(
			"native-wake",
			Date.now() + 3_600_000,
		);
		await parent.makeNativeAlarmDue();
		const wakeId = await runInDurableObject(parent, async (_actual, state) => {
			expect(await state.storage.getAlarm()).not.toBeNull();
			const [wake] = state.storage.sql
				.exec<{ id: string }>(
					"SELECT id FROM cf_agents_jobs WHERE capability LIKE 'cf:facet-wake:%'",
				)
				.toArray();
			expect(wake).toBeDefined();
			// Wake routing only needs the persisted identity. Fail any attempt to
			// repeat the registration write that errored in production.
			state.storage.sql.exec(`CREATE TRIGGER reject_facet_reregistration
				BEFORE INSERT ON cf_agents_sub_agents
				BEGIN SELECT RAISE(ABORT, 'unexpected facet registration'); END`);
			return wake!.id;
		});
		await abortAllDurableObjects();
		parent = await selected(name);
		const wakeStartedAt = Date.now();
		expect(await runDurableObjectAlarm(parent)).toBe(true);
		await expect
			.poll(async () => JSON.parse(await parent.nativeFollowup())?.time ?? 0)
			.toBeGreaterThanOrEqual(wakeStartedAt + 60_000);
		await abortAllDurableObjects();
		parent = await selected(name);
		expect(await parent.alarmAddress()).toEqual(address);
		const terminal = JSON.parse(await parent.nativeFollowup());
		const replay = await parent.admittedTurn("native-wake");
		expect(replay.result.assistantText).toContain("owned answer");
		expect(terminal?.payload).toEqual({
			runId: "native-wake",
			text: replay.result.assistantText,
		});
		expect(JSON.parse(await parent.admittedInspect()).stats.requests).toBe(2);
		await runInDurableObject(parent, async (actual, state) => {
			expect(
				state.storage.sql
					.exec("SELECT id FROM cf_agents_jobs WHERE id = ?", wakeId)
					.toArray(),
			).toEqual([{ id: wakeId }]);
			const unregistered = [
				address.ownerPath[0],
				{ className: "ConversationFacet", name: "unregistered" },
			];
			const drive = {
				capability: "cf:facet-wake",
				source: undefined,
				payload: { type: "drive" },
			};
			await expect(
				actual._cf_routeLifecycle(
					{ key: "unused", data: JSON.stringify(unregistered) },
					drive,
				),
			).resolves.toBe(false);
			expect(
				state.storage.sql.exec("SELECT * FROM cf_agents_sub_agents").toArray(),
			).toHaveLength(1);
			await actual.quarantineParent();
			await expect(
				actual._cf_routeLifecycle(
					{ key: "unused", data: JSON.stringify(address.ownerPath) },
					drive,
				),
			).rejects.toThrow(/admission denied/);
		});
	});
	it("binds real registered child input through eviction and denies held parent dispatch", async () => {
		const name = crypto.randomUUID();
		let parent = await selected(name);
		const first = await parent.admittedTurn("selected-turn");
		expect(JSON.parse(await parent.admittedInspect()).stats.requests).toBe(1);
		await abortAllDurableObjects();
		parent = await selected(name);
		expect(await parent.admittedTurn("selected-turn")).toEqual(first);
		expect(JSON.parse(await parent.admittedInspect()).stats.requests).toBe(1);
		await parent.quarantineParent();
		await runInDurableObject(parent, async (actual) => {
			await expect(actual.admittedTurn("denied-turn")).rejects.toThrow();
		});
		expect(JSON.parse(await parent.admittedInspect()).stats.requests).toBe(1);
	});
	it("cold quarantined child boots the inert receiver before Pi startup", async () => {
		const name = crypto.randomUUID();
		let parent = await selected(name);
		await parent.admittedTurn("quarantine-child");
		await parent.quarantineChild();
		await abortAllDurableObjects();
		parent = await selected(name);
		await runInDurableObject(parent, async (actual) => {
			await expect(actual.admittedInspect()).rejects.toThrow();
		});
	});
});

describe("native daily-log settlement", () => {
	for (const failDrain of [false, true])
		it(`settles known ACK atomically or rolls back failed drain (${failDrain}); fences recovery without original admission`, async () => {
			const { admittedTediDo } = await import("../tedi-do");
			const { RuntimeAdmissionDO } =
				await import("../../src/runtime-admission-do");
			const ns = (env as unknown as { PI_TEST: DurableObjectNamespace })
				.PI_TEST;
			await runInDurableObject(
				ns.get(ns.idFromName(crypto.randomUUID())),
				async (_agent, ctx) => {
					const owner = {
						tediId: "native-daily",
						orgId: "org",
						objectId: ctx.id.toString(),
					};
					const entry = {
						ts: 1000,
						role: "user",
						turnId: "turn",
						content: "native fixture",
					};
					ctx.storage.sql.exec(
						"CREATE TABLE cf_agents_state (id TEXT PRIMARY KEY,state TEXT)",
					);
					ctx.storage.sql.exec(
						"INSERT INTO cf_agents_state VALUES ('cf_state_row_id',?)",
						JSON.stringify(owner),
					);
					const entryKey = "memory:daily:entry:1";
					ctx.storage.kv.put(entryKey, entry);
					const admission = new RuntimeAdmissionDO(ctx.storage, owner);
					admission.gate.initialize({
						operationId: "baseline",
						state: "active",
						evidence: await admission.prepareEvidence("initialize"),
					});
					await admission.beginAcceptedTurn({
						runId: "original",
						sessionKey: "original",
						principalId: owner.tediId,
						input: { kind: "daily" },
						expectedGeneration: 1,
					});
					const parent = admittedTediDo(ctx, owner);
					parent.state = {
						...owner,
						slug: "native",
					};
					parent.ensureIdentity = async () => {};
					parent.dailyLogWriteLock = Promise.resolve();
					let transactional = false;
					const nativeTransaction = ctx.storage.transactionSync.bind(
						ctx.storage,
					);
					parent.ctx = {
						waitUntil: ctx.waitUntil.bind(ctx),
						id: ctx.id,
						storage: {
							get: ctx.storage.get.bind(ctx.storage),
							put: ctx.storage.put.bind(ctx.storage),
							sql: ctx.storage.sql,
							kv: {
								get: ctx.storage.kv.get.bind(ctx.storage.kv),
								put: ctx.storage.kv.put.bind(ctx.storage.kv),
								list: ctx.storage.kv.list.bind(ctx.storage.kv),
								delete: (key: string) => {
									expect(transactional).toBe(true);
									if (failDrain && key.startsWith("memory:daily:entry:"))
										throw new Error("synthetic drain failure");
									return ctx.storage.kv.delete(key);
								},
							},
							transactionSync: (run: () => unknown) =>
								nativeTransaction(() => {
									transactional = true;
									try {
										return run();
									} finally {
										transactional = false;
									}
								}),
						},
					};
					parent.env = {
						CORE_DATABASE_URL: (env as CoreStoreEnv).CORE_DATABASE_URL,
						CF_ACCOUNT_ID: "fixture",
						ARTIFACTS: {
							get: async () => ({
								[Symbol.dispose]() {},
								createToken: async () => ({ plaintext: "synthetic-token" }),
							}),
						},
					};
					const savedFetch = globalThis.fetch;
					let uploads = 0;
					const packet = (text: string) =>
						`${(new TextEncoder().encode(text).length + 4).toString(16).padStart(4, "0")}${text}`;
					globalThis.fetch = (async (
						url: unknown,
						init: RequestInit | undefined,
					) => {
						if (init?.method === "POST") {
							uploads++;
							admission.gate.quarantine({
								operationId: "hold-during-push",
								expectedGeneration: 1,
								reason: "fixture hold",
							});
							return new Response(
								packet(
									"\x01" +
										packet("unpack ok\n") +
										packet("ok refs/heads/main\n") +
										"0000",
								) + "0000",
								{
									headers: {
										"Content-Type": "application/x-git-receive-pack-result",
									},
								},
							);
						}
						const service = String(url).includes("git-receive-pack")
							? "git-receive-pack"
							: "git-upload-pack";
						return new Response(
							packet(`# service=${service}\n`) +
								"0000" +
								packet(
									"0000000000000000000000000000000000000000 capabilities^{}\0report-status delete-refs ofs-delta side-band-64k\n",
								) +
								"0000",
							{
								headers: {
									"Content-Type": `application/x-${service}-advertisement`,
								},
							},
						);
					}) as typeof fetch;
					try {
						const pendingKey = "runtime-admission-artifacts-pending";
						const queuedEntries = () =>
							[...ctx.storage.kv.list({ prefix: "memory:daily:entry:" })]
								.length;
						if (failDrain) {
							await expect(parent.onDailyLogFlush("original")).rejects.toThrow(
								"synthetic drain failure",
							);
							expect(
								ctx.storage.kv.get("runtime-admission-artifacts:original"),
							).toBeUndefined();
							expect(ctx.storage.kv.get(pendingKey)).toMatchObject({
								stage: "running",
							});
						} else {
							const receipt = await parent.onDailyLogFlush("original");
							expect(receipt.acknowledgedRef).toBe("refs/heads/main");
							expect(ctx.storage.kv.get(pendingKey)).toBeUndefined();
						}
						expect(queuedEntries()).toBe(failDrain ? 1 : 0);
						expect(admission.read()?.state).toBe("quarantined");
						if (!failDrain) {
							await ctx.storage.put(pendingKey, {
								runId: "lost",
								snapshot: [entry],
								keys: [entryKey],
								stage: "running",
							});
							ctx.storage.kv.put(entryKey, entry);
						}
						// Bypass the current turn check so only the original claim can stop recovery.
						parent.assertChatTurnActive = async () => {};
						await expect(parent.onDailyLogFlush("next-tick")).rejects.toThrow(
							/admission|claim|active|quarantined/i,
						);
						expect(uploads).toBe(1);

						expect(queuedEntries()).toBe(1);
					} finally {
						globalThis.fetch = savedFetch;
					}
				},
			);
		});
});
