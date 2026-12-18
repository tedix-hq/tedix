/** Every pre-dispatch branch that must seal an opened named-cron row, and the
 * terminal settlement, redrive, budget-suppression and orphan paths around it. */
import assert from "node:assert/strict";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-repo";
import { facetWorkflowTurnProbe, memoryStorage, tediDo } from "../test/tedi-do";
import {
	BillingAdmissionError,
	billingPolicyDeniedWorkflowResult,
} from "./billing-reservation-client";
import { ChatTurnWorkflow } from "./chat-turn-workflow";
import {
	cronPacingKey,
	type CronPacingState,
	finishCronTask,
} from "./cron-pacing";
import {
	EDITABLE_CRON_CALLBACK,
	type EditableCronWake,
} from "./editable-cron-jobs";
import { cronToolInput } from "./cron-tool-input";
import { CRON_BUDGET_SUPPRESSION_STORAGE_KEY } from "./cron-budget-control";
import { cronTurnMaxSteps } from "./cron-turn-outcome";
import {
	WORKFLOW_TERMINAL_MAX_REDRIVES,
	WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS,
} from "./workflow-terminal-reconciliation";

const payload = { name: "reflect", message: "Run the reflection cycle." };
const row = { id: "schedule-1", time: 1_700_000_000 };

type Stamp = { phase: string; status?: string; transitions?: unknown };

function cronFireProbe(fields: Record<string, unknown> = {}) {
	const stamps: Stamp[] = [];
	const dispatched: unknown[][] = [];
	const cleared: string[] = [];
	const storage = memoryStorage();
	const agent = tediDo({
		env: {},
		state: { tediId: "tedi-1", slug: "acme" },
		name: "isolate-acme",
		ctx: { storage },
		async cleanupOrphanSchedules() {
			return { orphaned: false };
		},
		async ensureIdentity() {},
		async cronBudgetSuppression() {
			return null;
		},
		async stampCronExecution(stamp: Stamp) {
			stamps.push(stamp);
		},
		async waitUntilStable() {
			return true;
		},
		async getScheduleById() {
			return null;
		},
		async schedule() {
			return { id: "watchdog" };
		},
		async runWorkflow(...args: unknown[]) {
			dispatched.push(args);
		},
		async clearWorkflowDispatch(id: string) {
			cleared.push(id);
		},
		async getPlatformClient() {
			return null;
		},
		...fields,
	});
	// Native cron stability belongs to the session facet, not the parent loop.
	agent.subAgent = async () => ({
		waitUntilStable: (options: unknown) => agent.waitUntilStable(options),
	});
	return { agent, stamps, dispatched, cleared, storage };
}

const finished = (stamps: Stamp[]) =>
	stamps.filter((stamp) => stamp.phase === "finished");

// --- a waitUntilStable throw seals the named execution before rethrow ---
{
	const probe = cronFireProbe({
		async waitUntilStable() {
			throw new Error("stability probe failed");
		},
	});
	await assert.rejects(probe.agent.onCronFire(payload, row), /stability probe/);
	assert.deepEqual(
		probe.stamps.map((stamp) => stamp.phase),
		["started", "finished"],
	);
	assert.equal(finished(probe.stamps)[0]?.status, "failure");
	assert.deepEqual(finished(probe.stamps)[0]?.transitions, {
		dispatched: false,
		stability: "error",
	});
}

// --- a waitUntilStable timeout seals the named execution ---
{
	const probe = cronFireProbe({
		async waitUntilStable() {
			return false;
		},
	});
	const recurring = {
		...payload,
		source: "tool" as const,
		pacing: { everyMs: 300_000 },
	};
	const outcome = await probe.agent.onCronFire(recurring, row);
	assert.deepEqual(outcome, {
		status: "skipped",
		reason: "conversation_unstable",
	});
	assert.deepEqual(finished(probe.stamps)[0]?.transitions, {
		dispatched: false,
		stability: "timeout",
	});
	assert.equal(
		(await probe.agent.onCronFire(recurring, row)).reason,
		"fire_already_finished",
	);
	assert.equal(probe.dispatched.length, 0);
}

// --- a dispatch-context persistence failure seals and aborts ---
{
	const probe = cronFireProbe();
	probe.storage.put = async () => {
		throw new Error("storage unavailable");
	};
	await assert.rejects(
		probe.agent.onCronFire(payload, row),
		/dispatch context could not be recorded/,
	);
	assert.equal(
		(finished(probe.stamps)[0]?.transitions as { dispatchContext?: string })
			?.dispatchContext,
		"error",
	);
	assert.equal(probe.dispatched.length, 0, "no untrackable workflow launches");
}

// --- a workflow dispatch throw seals the execution before the SDK retry ---
{
	const probe = cronFireProbe({
		async runWorkflow() {
			throw new Error("workflow binding unavailable");
		},
	});
	await assert.rejects(
		probe.agent.onCronFire(payload, row),
		/workflow binding unavailable/,
	);
	assert.equal(
		(finished(probe.stamps)[0]?.transitions as { workflowDispatch?: string })
			?.workflowDispatch,
		"error",
	);
	assert.equal(probe.cleared.length, 1);
}

// --- a healthy fire dispatches one trusted cron workflow ---
{
	const probe = cronFireProbe();
	const outcome = await probe.agent.onCronFire(payload, row);
	assert.equal(outcome.status, "dispatched");
	assert.equal(probe.dispatched.length, 1);
	assert.equal(
		(probe.dispatched[0]?.[1] as { trustedInstructionOrigin?: string })
			.trustedInstructionOrigin,
		"cron",
	);
	assert.deepEqual(finished(probe.stamps), [], "the workflow seals success");
}

// --- a suppressed fire stops before opening a run or execution stamp and
//     reports why and when it resumes ---
{
	const suppression = {
		resetAtMs: Date.now() + 3_600_000,
		reason: "Inference blocked by billing policy: monthly_credit_limit_reached",
	};
	const probe = cronFireProbe({
		async cronBudgetSuppression() {
			return suppression;
		},
	});
	const outcome = await probe.agent.onCronFire(payload, row);
	assert.equal(outcome.status, "suppressed");
	if (outcome.status === "suppressed") {
		assert.equal(outcome.reason, suppression.reason);
		assert.equal(
			outcome.resumesAt,
			new Date(suppression.resetAtMs).toISOString(),
		);
	}
	assert.deepEqual(probe.stamps, []);
	assert.equal(probe.dispatched.length, 0);
}

// --- orphan cleanup runs before an empty-message fire can return ---
{
	let cleanups = 0;
	const probe = cronFireProbe({
		async cleanupOrphanSchedules() {
			cleanups += 1;
			return { orphaned: false };
		},
	});
	const outcome = await probe.agent.onCronFire(
		{ name: "empty", message: " " },
		row,
	);
	assert.deepEqual(outcome, { status: "skipped", reason: "empty_message" });
	assert.equal(cleanups, 1);
}

// --- the workflow turn: cron-origin classification, ceilings, tool failure ---
async function workflowTurn(input: {
	trustedInstructionOrigin?: string;
	workItemId?: string;
	assistantText: string;
	toolFailure?: boolean;
}) {
	const { assistantText, toolFailure, ...turn } = input;
	const probe = facetWorkflowTurnProbe({
		async facetTurn() {
			return { assistantText, turnError: null };
		},
		fields: {
			peekPendingToolSteps: () =>
				toolFailure
					? [
							{
								stepNumber: 1,
								finishReason: "facet-tool-error",
								toolNames: ["consolidate"],
								toolResultCount: 1,
							},
						]
					: [],
		},
	});
	return {
		run: probe.run({ sessionKey: "cron:reflect", ...turn }),
		facetInputs: probe.facetInputs,
		commits: probe.commits,
	};
}

{
	// A maintenance cycle keeps the cron ceiling and starts from fresh history;
	// a missing reply is success because its deliverable is tool work.
	const turn = await workflowTurn({
		trustedInstructionOrigin: "cron",
		assistantText: "",
	});
	await turn.run;
	assert.equal(turn.facetInputs[0]?.maxSteps, cronTurnMaxSteps(40));
	assert.equal(turn.facetInputs[0]?.freshHistory, true);
	assert.match(
		String(turn.commits[0]?.assistantText),
		/^Cron maintenance cycle completed/,
	);
}
{
	// A wake (cron lane + Work Item) is real work: its own larger ceiling, and
	// it cannot inherit silent maintenance success.
	const turn = await workflowTurn({
		trustedInstructionOrigin: "cron",
		workItemId: "work-1",
		assistantText: "",
	});
	await assert.rejects(turn.run, /empty_assistant_message/);
	const wakeSteps = Number(turn.facetInputs[0]?.maxSteps);
	assert.ok(wakeSteps > cronTurnMaxSteps(40) && wakeSteps < 40);
}
{
	// An interactive turn gets the governed ceiling and must produce prose.
	const turn = await workflowTurn({ assistantText: "" });
	await assert.rejects(turn.run, /empty_assistant_message/);
	assert.equal(turn.facetInputs[0]?.maxSteps, 40);
	assert.equal(turn.facetInputs[0]?.freshHistory, false);
}
{
	// A fail-soft tool error in a maintenance cycle fails the run even though
	// the model wrote no prose; a Work wake is not replayed as failed maintenance.
	const maintenance = await workflowTurn({
		trustedInstructionOrigin: "cron",
		assistantText: "",
		toolFailure: true,
	});
	await assert.rejects(maintenance.run, /cron_tool_failure/);
	const wake = await workflowTurn({
		trustedInstructionOrigin: "cron",
		workItemId: "work-1",
		assistantText: "Reviewed.",
		toolFailure: true,
	});
	await wake.run;
	assert.equal(wake.commits.length, 1);
}

// --- tool failures are recorded on the durable step buffer ---
for (const finishReason of [
	"facet-tool-error",
	"facet-tool-unavailable",
	"facet-tool-authority-denied",
]) {
	const agent = tediDo({ peekPendingToolSteps: () => [{ finishReason }] });
	assert.equal(agent.runHadFacetToolError("run-1"), true, finishReason);
}
assert.equal(
	tediDo({
		peekPendingToolSteps: () => [{ finishReason: "facet-tool-proxy" }],
	}).runHadFacetToolError("run-1"),
	false,
);

for (const [label, execute, expected] of [
	[
		"resolved fail-soft envelope",
		async () => ({ ok: false }),
		"facet-tool-error",
	],
	["resolved success", async () => ({ ok: true }), "facet-tool-proxy"],
	[
		"thrown error",
		async () => {
			throw new Error("boom");
		},
		"facet-tool-error",
	],
] as const) {
	const completed: string[] = [];
	const returned: string[] = [];
	const agent = tediDo({
		state: { tediId: "tedi-1" },
		bufferFacetToolCall: () => 1,
		activeFacetTurnTools: new Map([["run-1", { probe: { execute } }]]),
		activeFacetTurnAuthorities: new Map(),
		activeFacetTurnConversations: new Map(),
		facetDispatchJournal: {
			claim: async () => true,
			markReturned: async (_call: unknown, reason: string) => {
				returned.push(reason);
			},
		},
		nativeToolLedger: {
			observe: (_context: unknown, _call: unknown, run: () => unknown) => run(),
		},
		async completeFacetToolCall(call: { finishReason: string }) {
			completed.push(call.finishReason);
		},
	});
	await agent.runtimeAdmission().beginAcceptedTurn({
		runId: "run-1",
		sessionKey: "main",
		principalId: agent.state.tediId,
		input: { kind: "original-tool-turn", text: "probe" },
		expectedGeneration: 1,
	});
	await agent.executeFacetTool({
		runId: "run-1",
		toolCallId: "call-1",
		tool: "probe",
		args: {},
	});
	assert.deepEqual(completed, [expected], label);
	assert.deepEqual(returned, [expected], `${label}: terminal receipt`);
}

// --- terminal reconciliation: redrive transient resets, bounded ---
async function reconcileProbe(
	context: Record<string, unknown>,
	status: unknown,
	options: { admitted?: boolean } = {},
) {
	const calls: string[] = [];
	const storage = memoryStorage({ "wfctx:wf-1": context });
	// Keep the original durable turn admission real; a process-local active map
	// or a reset error alone is not proof that another attempt is permitted.
	const agent = tediDo({
		ctx: { storage },
		workflowTerminalReconciliations: new Map<string, Promise<boolean>>(),
		async getPlatformClient() {
			return { listRuntimeEvents: async () => ({ events: [] }) };
		},
		async getWorkflowStatus() {
			return status;
		},
		async restartWorkflow(id: string, options: unknown) {
			calls.push(`restart:${id}:${JSON.stringify(options)}`);
		},
		async schedule(_delay: number, callback: string) {
			calls.push(`schedule:${callback}`);
		},
		async settleWorkflowFailure(id: string, error: string) {
			calls.push(`fail:${id}:${error}`);
		},
		async onWorkflowComplete(_name: string, id: string) {
			calls.push(`complete:${id}`);
		},
	});
	if (options.admitted !== false)
		await agent.runtimeAdmission().beginAcceptedTurn({
			runId: String(context.runId),
			sessionKey: String(context.sessionKey ?? "main"),
			principalId: agent.state.tediId,
			input: context,
			expectedGeneration: 1,
		});
	return { agent, calls, storage };
}

// The scheduler must see a reset so it retries the same poll in a fresh alarm.
for (const failingMethod of ["getWorkflowStatus", "schedule"] as const) {
	const context = { runId: "run-1", sessionKey: "main" };
	const { agent, calls, storage } = await reconcileProbe(context, {
		status: "running",
	});
	const reset = new Error(
		"SQL query failed: Durable Object's isolate exceeded its memory limit and was reset.",
	);
	const input = { workflowInstanceId: "wf-1", attempt: 1 };
	Object.assign(agent, {
		async [failingMethod]() {
			throw reset;
		},
	});
	await assert.rejects(
		agent.reconcileChatWorkflowTerminal(input),
		(e) => e === reset,
	);
	assert.deepEqual(calls, []);
	assert.deepEqual(storage.data.get("wfctx:wf-1"), context);

	const fresh = await reconcileProbe(context, { status: "complete" });
	assert.equal(await fresh.agent.reconcileChatWorkflowTerminal(input), true);
	assert.deepEqual(fresh.calls, ["complete:wf-1"]);
}

// A reset after the native restart must not exhaust the new poll series.
{
	const { agent, calls } = await reconcileProbe(
		{ runId: "run-1", sessionKey: "main", redriveNotBefore: 1 },
		{
			status: "errored",
			error: { message: "Durable Object reset because its code was updated" },
		},
	);
	const reset = new Error(
		"Durable Object's isolate exceeded its memory limit and was reset",
	);
	const lastPoll = {
		workflowInstanceId: "wf-1",
		attempt: WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS,
	};
	Object.assign(agent, {
		async schedule() {
			throw reset;
		},
	});
	await assert.rejects(agent.reconcileChatWorkflowTerminal(lastPoll), reset);
	assert.deepEqual(calls, ['restart:wf-1:{"resetTracking":false}']);

	const scheduled: unknown[] = [];
	Object.assign(agent, {
		async getWorkflowStatus() {
			return { status: "running" };
		},
		async schedule(_delay: number, _callback: string, payload: unknown) {
			scheduled.push(payload);
		},
	});
	await agent.reconcileChatWorkflowTerminal(lastPoll);
	assert.deepEqual(scheduled, [
		{ workflowInstanceId: "wf-1", attempt: 0, redriveCount: 1 },
	]);
}

for (const options of [{ admitted: false }]) {
	const probe = await reconcileProbe(
		{ runId: "run-1", sessionKey: "main" },
		{
			status: "errored",
			error: { message: "Durable Object reset because its code was updated" },
		},
		options,
	);
	await probe.agent.reconcileChatWorkflowTerminalInner({
		workflowInstanceId: "wf-1",
		attempt: 0,
	});
	assert.deepEqual(
		probe.calls,
		["fail:wf-1:Durable Object reset because its code was updated"],
		"an absent original admission must not restart or rearm",
	);
}
{
	const probe = await reconcileProbe(
		{ runId: "run-1", sessionKey: "main" },
		{
			status: "errored",
			error: { message: "Durable Object reset because its code was updated" },
		},
	);
	await probe.agent.reconcileChatWorkflowTerminalInner({
		workflowInstanceId: "wf-1",
		attempt: 0,
	});
	assert.deepEqual(probe.calls, ["schedule:reconcileChatWorkflowTerminal"]);
	const deferred = probe.storage.data.get("wfctx:wf-1") as Record<
		string,
		unknown
	>;
	assert.ok(Number(deferred.redriveNotBefore) > Date.now());
	assert.equal(
		deferred.redriveCount,
		undefined,
		"waiting consumes no redrive budget",
	);
	await probe.agent.reconcileChatWorkflowTerminalInner({
		workflowInstanceId: "wf-1",
		attempt: 0,
	});
	assert.equal(
		(probe.storage.data.get("wfctx:wf-1") as Record<string, unknown>)
			.redriveNotBefore,
		deferred.redriveNotBefore,
		"duplicate callbacks retain the original deadline",
	);
	probe.storage.data.set("wfctx:wf-1", {
		...deferred,
		redriveNotBefore: Date.now() - 1,
	});
	probe.calls.length = 0;
	await probe.agent.reconcileChatWorkflowTerminalInner({
		workflowInstanceId: "wf-1",
		attempt: 0,
	});
	assert.deepEqual(probe.calls, [
		'restart:wf-1:{"resetTracking":false}',
		"schedule:reconcileChatWorkflowTerminal",
	]);
	assert.equal(
		(probe.storage.data.get("wfctx:wf-1") as { redriveCount?: number })
			.redriveCount,
		1,
	);
}
// Redispatch must preserve the deadline and budget across successive resets.
{
	const context = {
		runId: "bounded-run",
		sessionKey: "main",
		userText: "Continue",
		userTs: Date.now(),
	};
	const probe = await reconcileProbe(context, {
		status: "errored",
		error: { message: "Durable Object reset because its code was updated" },
	});
	for (let count = 0; count < WORKFLOW_TERMINAL_MAX_REDRIVES; count++) {
		probe.calls.length = 0;
		const before = Date.now();
		await probe.agent.reconcileChatWorkflowTerminal({
			workflowInstanceId: "wf-1",
			attempt: 0,
		});
		const deferred = probe.storage.data.get("wfctx:wf-1") as Record<
			string,
			unknown
		>;
		assert.ok(Number(deferred.redriveNotBefore) >= before + 15_000);
		assert.ok(Number(deferred.redriveNotBefore) <= Date.now() + 30_000);
		await probe.agent.recordWorkflowDispatch("wf-1", context);
		assert.equal(
			(probe.storage.data.get("wfctx:wf-1") as Record<string, unknown>)
				.redriveNotBefore,
			deferred.redriveNotBefore,
		);
		assert.equal(
			(probe.storage.data.get("wfctx:wf-1") as Record<string, unknown>)
				.redriveCount ?? 0,
			count,
		);
		probe.storage.data.set("wfctx:wf-1", { ...deferred, redriveNotBefore: 1 });
		probe.calls.length = 0;
		await Promise.all(
			Array.from({ length: 3 }, () =>
				probe.agent.reconcileChatWorkflowTerminal({
					workflowInstanceId: "wf-1",
					attempt: 0,
				}),
			),
		);
		assert.equal(
			probe.calls.filter((call) => call.startsWith("restart:")).length,
			1,
		);
		assert.equal(
			(probe.storage.data.get("wfctx:wf-1") as Record<string, unknown>)
				.redriveCount,
			count + 1,
		);
		await probe.agent.recordWorkflowDispatch("wf-1", context);
	}
	probe.calls.length = 0;
	await probe.agent.reconcileChatWorkflowTerminal({
		workflowInstanceId: "wf-1",
		attempt: 0,
	});
	assert.equal(probe.calls.length, 1);
	assert.match(probe.calls[0]!, /^fail:wf-1:/);
}

// A delegated child lost to an isolate memory reset claims its run before the
// re-drive, so the platform orphan sweep does not fail it in the silent gap.
{
	const probe = await reconcileProbe(
		{
			runId: "child-run-1",
			sessionKey: "delegated:home-1",
			redriveNotBefore: 1,
		},
		{
			status: "errored",
			error: {
				message: "Alarm memory-limit strike 1/3; resetting isolate (#1825)",
			},
		},
	);
	const recorded: Array<Record<string, unknown>> = [];
	Object.assign(probe.agent, {
		async ensureIdentity() {},
		async getPlatformClient() {
			return {
				listRuntimeEvents: async () => ({ events: [] }),
				async recordRuntimeEvent(event: Record<string, unknown>) {
					recorded.push(event);
					probe.calls.push(`event:${String(event.kind)}`);
				},
			};
		},
	});
	const before = Date.now();
	await probe.agent.reconcileChatWorkflowTerminalInner({
		workflowInstanceId: "wf-1",
		attempt: 0,
	});
	assert.deepEqual(probe.calls, [
		"event:step.retry",
		'restart:wf-1:{"resetTracking":false}',
		"schedule:reconcileChatWorkflowTerminal",
	]);
	assert.equal(recorded[0]?.runId, "child-run-1");
	const marker = recorded[0]?.payload as {
		operation?: string;
		retryOwnedUntil?: string;
	};
	assert.equal(marker.operation, "workflow_redrive");
	assert.ok(
		Date.parse(String(marker.retryOwnedUntil)) - before >= 12 * 60_000,
		"the retry lease outlasts the orphan sweep's activity window",
	);
}
{
	const probe = await reconcileProbe(
		{ runId: "run-1", redriveCount: WORKFLOW_TERMINAL_MAX_REDRIVES },
		{
			status: "errored",
			error: { message: "Durable Object reset because its code was updated" },
		},
	);
	await probe.agent.reconcileChatWorkflowTerminalInner({
		workflowInstanceId: "wf-1",
		attempt: 0,
	});
	assert.equal(probe.calls.length, 1);
	assert.match(
		probe.calls[0]!,
		/^fail:wf-1:/,
		"exhausted redrives seal failure",
	);
}
{
	const probe = await reconcileProbe(
		{ runId: "run-1" },
		{ status: "errored", error: { message: "model refused" } },
	);
	await probe.agent.reconcileChatWorkflowTerminalInner({
		workflowInstanceId: "wf-1",
		attempt: 0,
	});
	assert.deepEqual(probe.calls, ["fail:wf-1:model refused"]);
}

// --- billing stops: suppress later fires, settle the run failed with the
//     assistant fallback, never as success ---
const billingStop = billingPolicyDeniedWorkflowResult(
	new BillingAdmissionError(
		"monthly_credit_limit_reached",
		"monthly credits used up",
	),
)!;
for (const result of [billingStop]) {
	const settled: unknown[][] = [];
	const storage = memoryStorage({
		"wfctx:wf-1": {
			runId: "run-1",
			cron: { name: "reflect", fireKey: "cron:x", startedAtIso: "t" },
		},
	});
	const agent = tediDo({
		ctx: { storage },
		async settleWorkflowFailure(...args: unknown[]) {
			settled.push(args);
		},
		async settleWorkflowSuccess() {
			throw new Error("a billing stop is not success");
		},
	});
	await agent.onWorkflowComplete("CHAT_TURN_WORKFLOW", "wf-1", result);
	assert.ok(storage.data.has(CRON_BUDGET_SUPPRESSION_STORAGE_KEY));
	assert.equal(settled.length, 1);
	assert.equal(settled[0]?.[1], result.error);
	assert.deepEqual(settled[0]?.[2], { assistantText: billingStop.text });
}

// --- the Workflow converts a deterministic billing rejection into a typed
//     terminal result instead of burning transient retries ---
for (const [error, expected] of [
	[
		new BillingAdmissionError(
			"monthly_credit_limit_reached",
			"monthly credits used up",
		),
		billingStop,
	],
] as const) {
	let attempts = 0;
	const completed: unknown[] = [];
	const workflow = Object.create(ChatTurnWorkflow.prototype) as InstanceType<
		typeof ChatTurnWorkflow
	>;
	Object.defineProperty(workflow, "agent", {
		value: {
			markChatWorkflowStarted: async () => true,
			runFacetWorkflowTurn: async () => {
				attempts += 1;
				throw error;
			},
		},
	});
	const result = await workflow.run(
		{
			instanceId: "wf-1",
			payload: {
				runId: "run-1",
				sessionKey: "cron:reflect",
				conversationId: "conversation",
				userText: "Run the reflection cycle.",
				userTs: 0,
				clientRequestId: "cron:x",
			},
		} as Parameters<typeof workflow.run>[0],
		{
			async do(_name: string, _config: unknown, callback: () => unknown) {
				return callback();
			},
			async sleep() {},
			async reportComplete(value: unknown) {
				completed.push(value);
			},
		} as unknown as Parameters<typeof workflow.run>[1],
	);
	assert.equal(attempts, 1);
	assert.equal(result.stopReason, expected.stopReason);
	assert.equal(result.error, expected.error);
	assert.equal(completed.length, 1);
}

// --- failure settlement commits the keyed fallback before clearing the
//     dispatch record, and mirrors it into the failed ledger chain ---
{
	const order: string[] = [];
	const storage = memoryStorage({
		"wfctx:wf-1": {
			runId: "run-1",
			sessionKey: "main",
			userText: "hello",
			userTs: 1,
			cron: { name: "reflect", fireKey: "cron:x", startedAtIso: "t" },
		},
	});
	const agent = tediDo({
		ctx: { storage },
		sessionHarness: {
			async appendTurn(_sessionKey: string, _turn: unknown, key: string) {
				order.push(`append:${key}`);
				return true;
			},
		},
		async stampCronExecution(stamp: Stamp) {
			order.push(`stamp:${stamp.status}`);
		},
		async mirrorFailedTurn(input: { assistant?: { content: string } }) {
			order.push(`mirror:${input.assistant?.content}`);
		},
		async clearWorkflowDispatch() {
			order.push("clear");
		},
	});
	await agent.mirrorWorkflowFailure("wf-1", "boom", "The turn failed.");
	assert.deepEqual(order, [
		`append:${deriveIdempotencyKey("run-1", "assistant")}`,
		"stamp:failure",
		"mirror:The turn failed.",
		"clear",
	]);
}

// --- orphaned-DO self-heal ---
function orphanProbe(options: {
	state?: Record<string, unknown>;
	canonical?: { isolateAgentId: string; retiredAt?: string } | null;
	name?: string;
	cancel?: (id: string) => Promise<boolean>;
	remaining?: string[];
}) {
	const cancelled: string[] = [];
	let dbReads = 0;
	const schedules = [
		{ id: "cron-row", callback: "onCronFire" },
		{ id: "maintenance-row", callback: "isolate-brain-digest" },
	];
	const readCanonical = async () => {
		dbReads += 1;
		return options.canonical === undefined
			? { isolateAgentId: "isolate-acme" }
			: options.canonical;
	};
	const agent = tediDo({
		name: options.name ?? "isolate-acme",
		ctx: { id: { toString: () => "opaque-id" } },
		state: options.state ?? { tediId: "tedi-1", slug: "acme" },
		env: {
			DB: {
				prepare: () => ({
					bind: () => ({
						first: readCanonical,
						all: async () => {
							const row = await readCanonical();
							return { results: row ? [row] : [], success: true, meta: {} };
						},
					}),
				}),
			},
		},
		async listSchedules() {
			return cancelled.length > 0
				? (options.remaining ?? []).map((id) => ({ id }))
				: schedules;
		},
		async cancelSchedule(id: string) {
			cancelled.push(id);
			return options.cancel ? options.cancel(id) : true;
		},
		async getScheduleById() {
			return null;
		},
	});
	return { agent, cancelled, reads: () => dbReads };
}
{
	// The canonical DO is never touched.
	const probe = orphanProbe({});
	const result = await probe.agent.cleanupOrphanSchedules();
	assert.equal(result.orphaned, false);
	assert.deepEqual(probe.cancelled, []);
}
{
	// A hard-deleted tedi row proves the orphan; every schedule class goes,
	// framework maintenance included.
	const probe = orphanProbe({ canonical: null });
	const result = await probe.agent.cleanupOrphanSchedules();
	assert.equal(result.orphaned, true);
	assert.deepEqual(probe.cancelled, ["cron-row", "maintenance-row"]);
	assert.deepEqual(result.cancelledScheduleIds, [
		"cron-row",
		"maintenance-row",
	]);
}
{
	// A rebind to another DO is also proof.
	const probe = orphanProbe({ canonical: { isolateAgentId: "isolate-new" } });
	assert.equal((await probe.agent.cleanupOrphanSchedules()).orphaned, true);
}
{
	// A retired tedi keeps its row and DO name, but its schedules still go.
	const probe = orphanProbe({
		canonical: { isolateAgentId: "isolate-acme", retiredAt: "2026-11-01" },
	});
	assert.equal((await probe.agent.cleanupOrphanSchedules()).orphaned, true);
	assert.deepEqual(probe.cancelled, ["cron-row", "maintenance-row"]);
}
{
	// Missing identity and a slug outside the operator allowlist are skipped
	// before any canonical lookup or cancellation.
	const noIdentity = orphanProbe({ state: {}, canonical: null });
	assert.equal(
		(await noIdentity.agent.cleanupOrphanSchedules()).skippedReason,
		"identity_missing",
	);
	const mismatch = orphanProbe({ canonical: null });
	assert.equal(
		(await mismatch.agent.cleanupOrphanSchedules({ expectedSlugs: ["other"] }))
			.skippedReason,
		"slug_mismatch",
	);
	assert.equal(noIdentity.reads() + mismatch.reads(), 0);
	assert.deepEqual([...noIdentity.cancelled, ...mismatch.cancelled], []);
}
{
	// A legacy unnamed object confirms a throwing cancel through the public
	// scheduler API; a named object records it as failed.
	const legacy = orphanProbe({
		canonical: null,
		name: "opaque-id",
		async cancel() {
			throw new Error("schedule:cancel event failed");
		},
	});
	const legacyResult = await legacy.agent.cleanupOrphanSchedules();
	assert.deepEqual(legacyResult.cancelledScheduleIds, [
		"cron-row",
		"maintenance-row",
	]);
	const named = orphanProbe({
		canonical: null,
		async cancel() {
			throw new Error("schedule:cancel event failed");
		},
	});
	assert.deepEqual(
		(await named.agent.cleanupOrphanSchedules()).failedScheduleIds,
		["cron-row", "maintenance-row"],
	);
}
{
	// An orphaned DO skips its cron fire.
	const probe = orphanProbe({ canonical: null });
	probe.agent.ensureIdentity = async () => {
		throw new Error("an orphan must not resolve identity or fire");
	};
	assert.deepEqual(await probe.agent.onCronFire(payload, row), {
		status: "skipped",
		reason: "orphaned_runtime",
	});
}

// --- the parent callback delegates to native maintenance services ---
{
	const calls: unknown[] = [];
	const maintenancePayload = { taskId: "isolate-daily-log-flush" as const };
	const maintenanceSchedule = {
		id: "maintenance-fire-1",
		time: row.time,
		callback: "onParentMaintenance",
		payload: maintenancePayload,
		type: "scheduled" as const,
	};
	const native = tediDo({
		maintenance: {
			async run(payload: unknown, schedule: unknown) {
				calls.push({ payload, schedule });
			},
		},
	});
	await native.onParentMaintenance(maintenancePayload, maintenanceSchedule);
	assert.deepEqual(calls, [
		{ payload: maintenancePayload, schedule: maintenanceSchedule },
	]);
}

// Each pre-dispatch throw leaves the same fire eligible for an SDK retry.
for (const failure of [
	"acceptRuntimeTurn",
	"waitUntilStable",
	"recordWorkflowDispatch",
] as const) {
	const probe = cronFireProbe();
	const recurring = {
		...payload,
		source: "tool" as const,
		pacing: { everyMs: 300_000 },
	};
	const key = cronPacingKey(payload.name);
	const eligibleAt = row.time * 1000;
	const previous: CronPacingState = {
		lastFireKey: "cron:previous-fire",
		finishedWorkflowId: "previous-workflow",
		finishedAt: eligibleAt - recurring.pacing.everyMs,
		eligibleAt,
	};
	await probe.storage.put(key, { ...previous });
	const original = probe.agent[failure];
	probe.agent[failure] = async () => {
		if (failure === "recordWorkflowDispatch") return false;
		throw new Error(failure);
	};
	await assert.rejects(
		probe.agent.onCronFire(recurring, row),
		failure === "recordWorkflowDispatch"
			? /dispatch context could not be recorded/
			: new RegExp(failure),
	);
	assert.deepEqual(await probe.storage.get(key), previous, failure);
	assert.equal(probe.dispatched.length, 0);
	probe.agent[failure] = original;
	assert.equal(
		(await probe.agent.onCronFire(recurring, row)).status,
		"dispatched",
		failure,
	);
	assert.equal(probe.dispatched.length, 1);
}

// Exercise the real fire and terminal-clear paths, not just the pacing helper.
for (const terminal of ["success", "failure", "cancelled"] as const) {
	const probe = cronFireProbe();
	const recurring = {
		...payload,
		source: "tool" as const,
		pacing: { everyMs: 300_000 },
	};
	const first = await probe.agent.onCronFire(recurring, row);
	assert.equal(first.status, "dispatched");
	const repeated = await probe.agent.onCronFire(recurring, row);
	assert.equal(
		repeated.reason,
		"previous_run_open",
		"same-fire retry retains its slot",
	);
	const replaced = await probe.agent.onCronFire(recurring, {
		id: "replacement",
		time: Date.now(),
	});
	assert.equal(replaced.reason, "previous_run_open");
	const terminalAgent = tediDo({
		ctx: { storage: probe.storage },
		async cleanupChatWorkflowImages() {},
		async stampCronExecution() {},
		async mirrorFailedTurn() {},
		async clearFanoutSlot() {},
		sessionHarness: {
			async appendTurn() {
				return true;
			},
		},
	});
	if (terminal === "success")
		await terminalAgent.onWorkflowComplete(
			"CHAT_TURN_WORKFLOW",
			first.workflowId,
		);
	else if (terminal === "failure")
		await terminalAgent.settleWorkflowFailure(
			first.workflowId,
			"model refused",
		);
	else await terminalAgent.clearWorkflowDispatch(first.workflowId, "cancelled");
	const state = await probe.storage.get<CronPacingState>(
		cronPacingKey(payload.name),
	);
	assert.equal(state?.open, undefined);
	assert.ok(state?.finishedAt);
	assert.equal(state.eligibleAt, state.finishedAt + 300_000);
	assert.equal(
		(await probe.agent.onCronFire(recurring, row)).reason,
		"fire_already_finished",
	);
	const cooldown = await probe.agent.onCronFire(recurring, {
		id: "replacement",
		time: Date.now(),
	});
	assert.equal(cooldown.reason, "completion_cooldown");
	probe.agent.listSchedules = async () => [
		{ ...row, callback: "onCronFire", type: "interval", payload: recurring },
	];
	const status = await probe.agent.cronTool({ action: "status" });
	assert.equal(status.jobs[0].pacing.deferred.reason, "completion_cooldown");
}
{
	const probe = cronFireProbe({
		async runWorkflow() {
			throw new Error("provider response lost");
		},
	});
	const recurring = {
		...payload,
		source: "tool" as const,
		pacing: { everyMs: 300_000 },
	};
	await assert.rejects(
		probe.agent.onCronFire(recurring, row),
		/provider response lost/,
	);
	assert.equal(
		probe.cleared.length,
		0,
		"uncertain dispatch retains native reconciliation context",
	);
	assert.equal(
		(await probe.agent.onCronFire(recurring, row)).reason,
		"previous_run_open",
	);
	assert.equal(probe.dispatched.length, 0);
}
{
	const probe = cronFireProbe();
	probe.storage.list = async () => {
		throw new Error("storage unavailable");
	};
	const outcome = await probe.agent.onCronFire(
		{ ...payload, source: "tool", pacing: { everyMs: 300_000 } },
		row,
	);
	assert.equal(outcome.reason, "pacing_state_unknown");
	assert.equal(
		(await probe.storage.get<CronPacingState>(cronPacingKey(payload.name)))
			?.deferred?.reason,
		"pacing_state_unknown",
	);
	assert.equal(probe.dispatched.length, 0);
}

// Exercise tool input, alarm rearming, and workflow dispatch across Berlin's
// spring-forward weekend. Then edit the paused job and resume the same ID.
{
	const wakes = new Map<string, EditableCronWake>();
	const { agent, storage, dispatched } = cronFireProbe({
		async listSchedules() {
			return [];
		},
		async cronProtectionError() {
			return null;
		},
		async schedule(
			time: Date | number,
			callback: string,
			wake: EditableCronWake,
		) {
			if (callback !== EDITABLE_CRON_CALLBACK) return { id: "watchdog" };
			assert.ok(time instanceof Date);
			assert.equal(time.getTime(), wake.at);
			const id = crypto.randomUUID();
			wakes.set(id, wake);
			return { id };
		},
		async cancelSchedule(id: string) {
			return wakes.delete(id);
		},
	});
	const clock = Date.now;
	Date.now = () => Date.parse("2026-03-26T07:00:00Z");
	try {
		const invalidZone = await agent.cronTool(
			cronToolInput.parse({
				action: "add",
				job: {
					name: "morning",
					message: "Review the queue",
					schedule: { kind: "cron", expr: "0 9 * * *", tz: "Mars/Base" },
				},
			}),
		);
		assert.deepEqual(invalidZone, {
			ok: false,
			error:
				"failed to schedule cron job: schedule.tz must be an IANA time zone",
		});
		assert.equal(wakes.size, 0);

		const added = await agent.cronTool(
			cronToolInput.parse({
				action: "add",
				job: {
					name: "morning",
					message: "Review the queue",
					session: "night-shadow",
					schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "Europe/Berlin" },
				},
			}),
		);
		assert.equal(added.ok, true, added.error);
		const id = added.job.id;
		assert.equal(added.created.sessionTarget, "night-shadow");
		assert.equal(added.job.sessionTarget, "night-shadow");
		const readSession = async () => {
			const { jobs } = await agent.cronTool({ action: "list" });
			return jobs.find((job: { id: string }) => job.id === id)?.sessionTarget;
		};
		assert.equal(await readSession(), "night-shadow");
		const fire = async (iso: string) => {
			assert.equal(wakes.size, 1);
			const [wakeId, wake] = [...wakes][0]!;
			assert.equal(new Date(wake.at).toISOString(), iso);
			wakes.delete(wakeId);
			Date.now = () => wake.at;
			await agent.onEditableCronWake(wake);
			const state = await storage.get<CronPacingState>(
				cronPacingKey("morning"),
			);
			assert.ok(state?.open, "an alarm dispatches a real cron workflow");
			await finishCronTask(
				storage,
				"morning",
				state.open.workflowId,
				wake.at + 15_000,
			);
			await storage.delete(`wfctx:${state.open.workflowId}`);
		};
		await fire("2026-03-26T08:00:00.000Z");
		await fire("2026-03-27T08:00:00.000Z");
		await fire("2026-03-30T07:00:00.000Z");
		assert.equal(dispatched.length, 3);
		assert.equal(
			(dispatched[0]![1] as { sessionKey: string }).sessionKey,
			"night-shadow",
		);
		assert.match(
			(dispatched[2]![1] as { userText: string }).userText,
			/Europe\/Berlin/,
		);

		const stale = [...wakes.values()][0]!;
		const paused = await agent.cronTool(
			cronToolInput.parse({ action: "pause", id }),
		);
		assert.equal(paused.job.id, id);
		assert.equal(paused.job.nextRunIso, null);
		assert.equal(wakes.size, 0);
		const edited = await agent.cronTool(
			cronToolInput.parse({
				action: "edit",
				id,
				job: {
					message: "Review the new queue",
					schedule: { expr: "0 8 * * 1-5" },
				},
			}),
		);
		assert.equal(edited.job.id, id);
		assert.equal(edited.job.paused, true);
		assert.equal(edited.job.sessionTarget, "night-shadow");
		assert.equal(edited.job.tz, "Europe/Berlin");
		const updated = await agent.cronTool(
			cronToolInput.parse({
				action: "update",
				id,
				job: { sessionTarget: "night-shadow-edited" },
			}),
		);
		assert.equal(updated.job.sessionTarget, "night-shadow-edited");
		assert.equal(await readSession(), "night-shadow-edited");
		assert.equal(wakes.size, 0);
		await agent.onEditableCronWake(stale);
		assert.equal(dispatched.length, 3);

		Date.now = () => Date.parse("2026-03-30T12:00:00Z");
		const resumed = await agent.cronTool(
			cronToolInput.parse({ action: "resume", id }),
		);
		assert.equal(resumed.job.id, id);
		assert.equal(resumed.job.paused, false);
		await fire("2026-03-31T06:00:00.000Z");
		assert.equal(dispatched.length, 4);
		assert.equal(
			(dispatched[3]![1] as { sessionKey: string }).sessionKey,
			"night-shadow-edited",
		);
		assert.match(
			(dispatched[3]![1] as { userText: string }).userText,
			/Review the new queue/,
		);
	} finally {
		Date.now = clock;
	}
}
