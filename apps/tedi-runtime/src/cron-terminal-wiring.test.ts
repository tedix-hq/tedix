import "../test/mocked-core-store";
/** Every pre-dispatch branch that must seal an opened named-cron row, and the
 * terminal settlement, redrive, budget-suppression and orphan paths around it. */
import assert from "node:assert/strict";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import { facetWorkflowTurnProbe, memoryStorage, tediDo } from "../test/tedi-do";
import { BillingAdmissionError } from "./billing-policy-denial";
import { ChatTurnWorkflow } from "./chat-turn-workflow";
import { CRON_EXPIRY_CALLBACK, type CronExpiryWake } from "./cron-expiry";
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
import { CRON_TURN_MAX_STEPS } from "./cron-turn-outcome";
import { manageSchedules } from "./request-admin-schedules";
import {
	WORKFLOW_TERMINAL_MAX_REDRIVES,
	WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS,
} from "./workflow-terminal-reconciliation";

const payload = { name: "reflect", message: "Run the reflection cycle." };
const row = { id: "schedule-1", time: 1_700_000_000 };
const recurring = {
	...payload,
	source: "tool" as const,
	pacing: { everyMs: 300_000 },
};
const nextRow = { id: "replacement", time: Date.now() };

type Stamp = {
	phase: string;
	fireKey: string;
	status?: string;
	error?: string;
};

function cronFireProbe(fields: Record<string, unknown> = {}) {
	const stamps: Stamp[] = [];
	const dispatched: unknown[][] = [];
	const cleared: string[] = [];
	const storage = memoryStorage();
	const agent = tediDo({
		state: { tediId: "tedi-1", slug: "acme" },
		name: "isolate-acme",
		ctx: { storage },
		async cleanupOrphanSchedules() {
			return { orphaned: false };
		},
		async ensureIdentity() {},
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

function assertFailedFire(stamps: Stamp[], error: RegExp) {
	const [start, end] = stamps;
	assert.deepEqual(
		stamps.map((stamp) => stamp.phase),
		["started", "finished"],
	);
	assert.equal(end?.fireKey, start?.fireKey);
	assert.equal(end?.status, "failure");
	assert.match(end?.error ?? "", error);
}

// A stability timeout consumes the fire; thrown failures below allow a retry.
{
	const probe = cronFireProbe({
		async waitUntilStable() {
			return false;
		},
	});
	const outcome = await probe.agent.onCronFire(recurring, row);
	assert.deepEqual(outcome, {
		status: "skipped",
		reason: "conversation_unstable",
	});
	assertFailedFire(probe.stamps, /conversation did not become stable/);
	assert.equal(
		(await probe.agent.onCronFire(recurring, row)).reason,
		"fire_already_finished",
	);
	assert.equal(probe.dispatched.length, 0);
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
	assertFailedFire(probe.stamps, /workflow binding unavailable/);
	assert.equal(probe.cleared.length, 1);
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
	toolFinishReason?: string;
}) {
	const { assistantText, toolFinishReason, ...turn } = input;
	const probe = facetWorkflowTurnProbe({
		async facetTurn() {
			return { assistantText, turnError: null };
		},
		fields: {
			peekPendingToolSteps: () =>
				toolFinishReason
					? [
							{
								stepNumber: 1,
								finishReason: toolFinishReason,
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
		toolFinishReason: "facet-tool-proxy",
	});
	await turn.run;
	assert.equal(turn.facetInputs[0]?.maxSteps, CRON_TURN_MAX_STEPS);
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
	assert.ok(wakeSteps > CRON_TURN_MAX_STEPS && wakeSteps < 40);
}
{
	// An interactive turn gets the governed ceiling and must produce prose.
	const turn = await workflowTurn({ assistantText: "" });
	await assert.rejects(turn.run, /empty_assistant_message/);
	assert.equal(turn.facetInputs[0]?.maxSteps, 40);
	assert.equal(turn.facetInputs[0]?.freshHistory, false);
}
for (const toolFinishReason of [
	"facet-tool-error",
	"facet-tool-unavailable",
	"facet-tool-authority-denied",
]) {
	const maintenance = await workflowTurn({
		trustedInstructionOrigin: "cron",
		assistantText: "",
		toolFinishReason,
	});
	await assert.rejects(maintenance.run, /cron_tool_failure/, toolFinishReason);
}
{
	// A Work wake is not replayed as failed maintenance.
	const wake = await workflowTurn({
		trustedInstructionOrigin: "cron",
		workItemId: "work-1",
		assistantText: "Reviewed.",
		toolFinishReason: "facet-tool-error",
	});
	await wake.run;
	assert.equal(wake.commits.length, 1);
}

// A resolved failure envelope must be visible to settlement and replay.
{
	const completed: string[] = [];
	const returned: string[] = [];
	const agent = tediDo({
		state: { tediId: "tedi-1" },
		bufferFacetToolCall: () => 1,
		activeFacetTurnTools: new Map([
			["run-1", { probe: { execute: async () => ({ ok: false }) } }],
		]),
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
	assert.deepEqual(completed, ["facet-tool-error"]);
	assert.deepEqual(returned, ["facet-tool-error"]);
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
	agent.getWorkflowStatus = async () => ({ status: "complete" });
	await agent.reconcileChatWorkflowTerminal(lastPoll);
	assert.equal(calls.at(-1), "complete:wf-1");
}

{
	const probe = await reconcileProbe(
		{ runId: "run-1", sessionKey: "main" },
		{
			status: "errored",
			error: { message: "Durable Object reset because its code was updated" },
		},
		{ admitted: false },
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
	const poll = { workflowInstanceId: "wf-1", attempt: 0 };
	const reconcile = () => probe.agent.reconcileChatWorkflowTerminal(poll);
	const readContext = () =>
		probe.storage.get<{
			redriveNotBefore?: number;
			redriveCount?: number;
		}>("wfctx:wf-1");
	for (let count = 0; count < WORKFLOW_TERMINAL_MAX_REDRIVES; count++) {
		probe.calls.length = 0;
		const before = Date.now();
		await reconcile();
		assert.deepEqual(probe.calls, ["schedule:reconcileChatWorkflowTerminal"]);
		const deferred = await readContext();
		assert.ok(deferred?.redriveNotBefore && deferred.redriveNotBefore > before);
		await reconcile();
		assert.equal(
			(await readContext())?.redriveNotBefore,
			deferred.redriveNotBefore,
			"duplicate polls retain the original deadline",
		);
		await probe.agent.recordWorkflowDispatch("wf-1", context);
		assert.equal(
			(await readContext())?.redriveNotBefore,
			deferred.redriveNotBefore,
			"redispatch retains the original deadline",
		);
		assert.equal((await readContext())?.redriveCount ?? 0, count);
		probe.storage.data.set("wfctx:wf-1", { ...deferred, redriveNotBefore: 1 });
		probe.calls.length = 0;
		await Promise.all([reconcile(), reconcile()]);
		assert.deepEqual(probe.calls, [
			'restart:wf-1:{"resetTracking":false}',
			"schedule:reconcileChatWorkflowTerminal",
		]);
		await probe.agent.recordWorkflowDispatch("wf-1", context);
	}
	probe.calls.length = 0;
	await reconcile();
	assert.deepEqual(probe.calls, [
		"fail:wf-1:Durable Object reset because its code was updated",
	]);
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
		{ runId: "run-1" },
		{ status: "errored", error: { message: "model refused" } },
	);
	await probe.agent.reconcileChatWorkflowTerminalInner({
		workflowInstanceId: "wf-1",
		attempt: 0,
	});
	assert.deepEqual(probe.calls, ["fail:wf-1:model refused"]);
}

// A billing stop commits a keyed fallback and suppresses subsequent fires.
{
	const reason = "monthly credits used up";
	const order: string[] = [];
	const { agent, dispatched } = cronFireProbe({
		sessionHarness: {
			async appendTurn(
				_sessionKey: string,
				turn: { content: string },
				key: string,
			) {
				order.push(`append:${key}:${turn.content}`);
				return true;
			},
		},
		async stampCronExecution(stamp: Stamp) {
			order.push(`${stamp.phase}:${stamp.fireKey}:${stamp.status ?? ""}`);
		},
		async mirrorFailedTurn(input: {
			assistant?: { content: string };
			error: string;
		}) {
			assert.match(input.error, /monthly credits used up/);
			order.push(`mirror:${input.assistant?.content}`);
		},
		async clearWorkflowDispatch() {
			order.push("clear");
		},
		async clearFanoutSlot() {},
	});
	const fire = await agent.onCronFire(payload, row);
	assert.equal(fire.status, "dispatched");

	let attempts = 0;
	const workflow = Object.create(
		ChatTurnWorkflow.prototype,
	) as ChatTurnWorkflow;
	Object.defineProperty(workflow, "agent", {
		value: {
			markChatWorkflowStarted: async () => true,
			runFacetWorkflowTurn: async () => {
				attempts += 1;
				throw new BillingAdmissionError("monthly_credit_limit_reached", reason);
			},
		},
	});
	type WorkflowEvent = Parameters<typeof workflow.run>[0];
	const { agentName: _agentName, ...params } =
		dispatched[0]?.[1] as WorkflowEvent["payload"];
	const result = await workflow.run(
		{ instanceId: fire.workflowId, payload: params } as WorkflowEvent,
		{
			async do(
				_name: string,
				_config: unknown,
				callback: (context: unknown) => unknown,
			) {
				return callback({ attempt: 1 });
			},
			async sleep() {},
			async reportComplete(value: unknown) {
				await agent.onWorkflowComplete(
					"CHAT_TURN_WORKFLOW",
					fire.workflowId,
					value,
				);
			},
		} as unknown as Parameters<typeof workflow.run>[1],
	);
	assert.equal(attempts, 1);
	assert.ok(result.text, "a denied fire has an assistant fallback");
	assert.deepEqual(order, [
		`started:${fire.fireKey}:`,
		`append:${deriveIdempotencyKey(fire.runId, "assistant")}:${result.text}`,
		`finished:${fire.fireKey}:failure`,
		`mirror:${result.text}`,
		"clear",
	]);
	order.length = 0;
	agent.acceptRuntimeTurn = async () => {
		throw new Error("a suppressed fire must not open a run");
	};
	const next = await agent.onCronFire(payload, nextRow);
	assert.equal(next.status, "suppressed");
	assert.equal(next.reason, reason);
	assert.ok(Date.parse(next.resumesAt) > Date.now());
	assert.deepEqual(order, [], "a suppressed fire opens no execution stamp");
	assert.equal(dispatched.length, 1);
}

// --- orphaned-DO self-heal ---
function orphanProbe(options: {
	state?: Record<string, unknown>;
	canonical?: {
		isolateAgentId: string;
		retiredAt?: string;
		status?: string;
	} | null;
	cancel?: (id: string) => Promise<boolean>;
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
		name: "isolate-acme",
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
			return schedules.filter(({ id }) => !cancelled.includes(id));
		},
		async cancelSchedule(id: string) {
			cancelled.push(id);
			return options.cancel ? options.cancel(id) : true;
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
	const canonical = { isolateAgentId: "isolate-acme", status: "paused" };
	const probe = orphanProbe({ canonical });
	assert.deepEqual(await probe.agent.onCronFire(payload, row), {
		status: "skipped",
		reason: "tedi_paused",
	});
	assert.deepEqual(probe.cancelled, []);
	canonical.status = "active";
	assert.equal(
		(await probe.agent.cleanupOrphanSchedules()).skippedReason,
		undefined,
	);
}
// A deletion, rebind or retirement each clears both schedule classes.
for (const canonical of [
	null,
	{ isolateAgentId: "isolate-new" },
	{ isolateAgentId: "isolate-acme", retiredAt: "2026-11-01" },
]) {
	const probe = orphanProbe({ canonical });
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
	// A cancel that throws is recorded as failed.
	const probe = orphanProbe({
		canonical: null,
		async cancel() {
			throw new Error("schedule:cancel event failed");
		},
	});
	assert.deepEqual(
		(await probe.agent.cleanupOrphanSchedules()).failedScheduleIds,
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

// Each pre-dispatch throw leaves the same fire eligible for an SDK retry.
for (const [failure, error] of [
	["acceptRuntimeTurn", /acceptRuntimeTurn/],
	["waitUntilStable", /waitUntilStable/],
	["dispatch-storage", /dispatch context could not be recorded/],
] as const) {
	const probe = cronFireProbe();
	const key = cronPacingKey(payload.name);
	const eligibleAt = row.time * 1000;
	const previous: CronPacingState = {
		lastFireKey: "cron:previous-fire",
		finishedWorkflowId: "previous-workflow",
		finishedAt: eligibleAt - recurring.pacing.everyMs,
		eligibleAt,
	};
	await probe.storage.put(key, previous);
	const put = probe.storage.put;
	const accept = probe.agent.acceptRuntimeTurn;
	const wait = probe.agent.waitUntilStable;
	if (failure === "dispatch-storage") {
		probe.storage.put = async (key, value) => {
			if (key.startsWith("wfctx:")) throw new Error("storage unavailable");
			await put.call(probe.storage, key, value);
		};
	} else {
		probe.agent[failure] = async () => {
			throw new Error(failure);
		};
	}
	await assert.rejects(probe.agent.onCronFire(recurring, row), error);
	if (failure !== "acceptRuntimeTurn") assertFailedFire(probe.stamps, error);
	assert.deepEqual(await probe.storage.get(key), previous, failure);
	assert.equal(probe.dispatched.length, 0);
	probe.storage.put = put;
	probe.agent.acceptRuntimeTurn = accept;
	probe.agent.waitUntilStable = wait;
	assert.equal(
		(await probe.agent.onCronFire(recurring, row)).status,
		"dispatched",
		failure,
	);
}

// Exercise the real fire and terminal-clear paths, not just the pacing helper.
for (const terminal of ["success", "failure", "cancelled"] as const) {
	const probe = cronFireProbe();
	const first = await probe.agent.onCronFire(recurring, row);
	assert.equal(first.status, "dispatched");
	if (terminal === "success") {
		assert.equal(probe.dispatched.length, 1);
		assert.equal(
			(probe.dispatched[0]?.[1] as { trustedInstructionOrigin?: string })
				.trustedInstructionOrigin,
			"cron",
		);
		assert.deepEqual(finished(probe.stamps), [], "the workflow seals success");
		for (const fire of [row, nextRow]) {
			assert.equal(
				(await probe.agent.onCronFire(recurring, fire)).reason,
				"previous_run_open",
			);
		}
	}
	const terminalAgent = tediDo({
		ctx: { storage: probe.storage },
		async cleanupChatWorkflowImages() {},
		async stampCronExecution(stamp: Stamp) {
			probe.stamps.push(stamp);
		},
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
	if (terminal === "success") {
		const [stamp] = finished(probe.stamps);
		assert.equal(stamp?.fireKey, first.fireKey);
		assert.equal(stamp?.status, "success");
	}
	assert.equal(
		(await probe.agent.onCronFire(recurring, row)).reason,
		"fire_already_finished",
	);
	const cooldown = await probe.agent.onCronFire(recurring, nextRow);
	assert.equal(cooldown.reason, "completion_cooldown");
	if (terminal === "success") {
		probe.agent.listSchedules = async () => [
			{ ...row, callback: "onCronFire", type: "interval", payload: recurring },
		];
		const status = await probe.agent.cronTool({ action: "status" });
		assert.equal(status.jobs[0].pacing.deferred.reason, "completion_cooldown");
	}
}
{
	const probe = cronFireProbe({
		async runWorkflow() {
			throw new Error("provider response lost");
		},
	});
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
}
{
	const probe = cronFireProbe();
	probe.storage.list = async () => {
		throw new Error("storage unavailable");
	};
	const outcome = await probe.agent.onCronFire(recurring, row);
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
	Date.now = () => Date.parse("2026-03-27T07:00:00Z");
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
		assert.equal(invalidZone.ok, false);
		assert.match(invalidZone.error, /IANA time zone/);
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
			undefined,
			"person-example",
		);
		assert.equal(added.ok, true, added.error);
		const id = added.job.id;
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
		await fire("2026-03-27T08:00:00.000Z");
		await fire("2026-03-30T07:00:00.000Z");
		assert.equal(
			(dispatched[0]![1] as { sessionKey: string }).sessionKey,
			"night-shadow",
		);
		// The job's runs act for the person who wrote it, until anyone else edits it.
		const scheduledBy = (run: number) =>
			(dispatched[run]![1] as { scheduledBy?: string }).scheduledBy;
		assert.equal(scheduledBy(0), "person-example");
		assert.match(
			(dispatched[1]![1] as { userText: string }).userText,
			/Europe\/Berlin/,
		);

		const offboardingUrl = new URL(
			"https://runtime.invalid/__admin/schedules/offboarding",
		);
		const scheduleHost = Object.assign(agent, {
			unknownRecord: (value: unknown) =>
				value && typeof value === "object"
					? (value as Record<string, unknown>)
					: null,
		}) as unknown as Parameters<typeof manageSchedules>[0];
		const takeOver = (expectedScheduledBy: string) =>
			manageSchedules(
				scheduleHost,
				new Request(offboardingUrl, {
					method: "POST",
					body: JSON.stringify({
						id,
						action: "authorize",
						expectedScheduledBy,
						scheduledBy: "new-colleague",
						instructions: "Review stock with the new account.",
					}),
				}),
				offboardingUrl,
			);
		assert.equal((await takeOver("stale-person")).status, 409);
		const outdatedWake = [...wakes.values()][0]!;
		const receipt = await takeOver("person-example");
		assert.deepEqual(await receipt.json(), {
			ok: true,
			paused: false,
			nextRunAt: "2026-03-31T07:00:00.000Z",
		});
		await agent.onEditableCronWake(outdatedWake);
		assert.equal(dispatched.length, 2);
		await fire("2026-03-31T07:00:00.000Z");
		const handedOver = dispatched[2]![1] as {
			sessionKey: string;
			userText: string;
		};
		assert.match(handedOver.sessionKey, /^agent:main:schedule-handover-/);
		assert.match(handedOver.userText, /Review stock with the new account/);
		assert.equal(scheduledBy(2), "new-colleague");

		const stale = [...wakes.values()][0]!;
		const paused = await agent.cronTool(
			cronToolInput.parse({ action: "pause", id }),
		);
		assert.equal(paused.job.nextRunIso, null);
		assert.equal(wakes.size, 0);
		await agent.cronTool(
			cronToolInput.parse({
				action: "edit",
				id,
				job: {
					message: "Review the new queue",
					schedule: { expr: "0 8 * * 1-5" },
				},
			}),
		);
		await agent.cronTool(
			cronToolInput.parse({
				action: "update",
				id,
				job: { sessionTarget: "night-shadow-edited" },
			}),
		);
		assert.equal(wakes.size, 0);
		await agent.onEditableCronWake(stale);
		assert.equal(dispatched.length, 3);

		Date.now = () => Date.parse("2026-03-31T12:00:00Z");
		const resumed = await agent.cronTool(
			cronToolInput.parse({ action: "resume", id }),
		);
		assert.equal(resumed.job.id, id);
		await fire("2026-04-01T06:00:00.000Z");
		assert.equal(dispatched.length, 4);
		const last = dispatched[3]![1] as { sessionKey: string; userText: string };
		assert.equal(last.sessionKey, "night-shadow-edited");
		assert.match(last.userText, /Review the new queue/);
		assert.equal(scheduledBy(3), undefined);
	} finally {
		Date.now = clock;
	}
}

{
	const expiryWakes: CronExpiryWake[] = [];
	const notices: string[] = [];
	const { agent, dispatched } = cronFireProbe({
		state: { orgId: "org-example", tediId: "tedi-1", slug: "acme" },
		env: {
			API_SERVICE: {
				async postTediScheduleNotice(input: {
					phase: string;
					expiresAtMs: number;
				}) {
					notices.push(
						`${input.phase}:${new Date(input.expiresAtMs).toISOString()}`,
					);
				},
			},
		},
		listSchedules: () => [],
		getScheduleById: () => undefined,
		cronProtectionError: async () => null,
		schedule: async (_at: Date, callback: string, wake: CronExpiryWake) => {
			if (callback === CRON_EXPIRY_CALLBACK) expiryWakes.push(wake);
			return { id: crypto.randomUUID() };
		},
		cancelSchedule: async () => true,
	});
	const clock = Date.now;
	const setTime = (iso: string) => {
		Date.now = () => Date.parse(iso);
	};
	try {
		setTime("2026-12-30T12:00:00Z");
		const added = await agent.cronTool(
			cronToolInput.parse({
				action: "add",
				job: {
					message: "Check the ledger.",
					schedule: { kind: "cron", expr: "0 9 1 * *", tz: "UTC" },
				},
			}),
		);
		assert.equal(added.job.stopNotice, "Stops on 29 January");
		const { id } = added.job;
		const [oldStop, oldWarning] = expiryWakes;
		const renewed = await agent.cronTool({ action: "renew", id });
		assert.equal(renewed.job.id, id);
		assert.equal(renewed.job.nextRunIso, added.job.nextRunIso);
		assert.equal(renewed.job.stopNotice, "Stops on 28 February");
		const [, , stop, warning] = expiryWakes;
		setTime("2027-01-22T12:00:00Z");
		await agent.onCronExpiryWake(oldWarning);
		setTime("2027-01-29T12:00:00Z");
		await agent.onCronExpiryWake(oldStop);
		assert.deepEqual(notices, []);
		setTime("2027-02-21T12:00:00Z");
		await agent.onCronExpiryWake(warning);
		setTime("2027-02-28T12:00:00Z");
		await agent.onCronExpiryWake(stop);
		await agent.onCronExpiryWake(stop);
		assert.deepEqual(notices, [
			"warning:2027-02-28T12:00:00.000Z",
			"stopped:2027-02-28T12:00:00.000Z",
		]);
		assert.equal((await agent.cronTool({ action: "list" })).jobs.length, 0);
		assert.equal(dispatched.length, 0);
	} finally {
		Date.now = clock;
	}
}
