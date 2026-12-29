import "../test/mocked-core-store";
/**
 * Cron schedule and recovery contracts. Fire, suppression and redrive wiring
 * are exercised in cron-terminal-wiring.test.ts.
 */
import assert from "node:assert/strict";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import {
	facetWorkflowTurnProbe,
	MCP_FACET_TURN_INPUT,
	mcpFacetTurnProbe,
	tediDo,
} from "../test/tedi-do";
import { buildFacetWorkflowTurnInput } from "./chat-turn-input";
import { ChatTurnWorkflow } from "./chat-turn-workflow";
import {
	applyCronReconcileActions,
	applyTediCronPolicyOverrides,
	type CronReconcileAction,
	type CronTemplateLike,
	planCronReconcile,
} from "./cron-reconcile";
import {
	cronSchedulesSupersededByName,
	conversationalScheduleCreationReceipt,
	writeConversationalSchedule,
} from "./conversational-cron-schedule";
import {
	cronScheduleCeilingError,
	isCronFireExpired,
	MAX_SCHEDULED_JOBS,
	protectedCronNameError,
	resolveCronExpiry,
} from "./cron-schedule-policy";
import {
	resolveCronSessionKey,
	type ScheduleLike,
	scheduleToAdminSchedule,
	scheduleToCronJob,
} from "./cron-schedule";
import { shouldRunTrajectoryMining } from "./cron-fire";
import { isOrphanedIsolateDo } from "./orphan-schedules";
import {
	buildCronExecutionStart,
	buildCronPreDispatchFailure,
	summarizeCronTurnTransitions,
} from "./cron-execution-stamps";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { guestReminderCron } from "./cron-tool";
import { type RuntimeCronHost } from "./runtime-cron";

{
	const session = "workspace-reminder:own-chat";
	const schedules = [
		{
			id: "own",
			callback: "onCronFire",
			type: "scheduled",
			time: 2_000_000_000,
			payload: {
				source: "tool",
				name: "chat-reminder-own",
				sessionKey: session,
			},
		},
		{
			id: "other-chat",
			callback: "onCronFire",
			type: "scheduled",
			time: 2_000_000_000,
			payload: {
				source: "tool",
				name: "chat-reminder-other",
				sessionKey: "workspace-reminder:other-chat",
			},
		},
	] satisfies Awaited<ReturnType<RuntimeCronHost["listSchedules"]>>;
	const host = {
		ctx: {
			storage: { get: async () => undefined, list: async () => new Map() },
		},
		listSchedules: async () => schedules,
		getScheduleById: async (id: string) =>
			schedules.find((row) => row.id === id),
		cronProtectionError: async () => null,
		cancelSchedule: async (id: string) => {
			const index = schedules.findIndex((row) => row.id === id);
			return index >= 0 && schedules.splice(index, 1).length === 1;
		},
	} as unknown as RuntimeCronHost;
	const listed = (await guestReminderCron(
		host,
		{ action: "list" },
		session,
	)) as {
		jobs: Array<{ id: string }>;
	};
	assert.deepEqual(
		listed.jobs.map(({ id }) => id),
		["own"],
	);
	assert.deepEqual(
		await guestReminderCron(
			host,
			{ action: "remove", id: "other-chat" },
			session,
		),
		{
			ok: false,
			error: "No active reminder with that ID in this chat.",
			notApplied: true,
		},
	);
	assert.deepEqual(
		await guestReminderCron(host, { action: "remove", id: "own" }, session),
		{
			ok: true,
			removed: true,
			id: "own",
		},
	);
	assert.deepEqual(
		schedules.map(({ id }) => id),
		["other-chat"],
	);
}

// resolveCronSessionKey ------------------------------------------------------
assert.equal(
	resolveCronSessionKey(undefined),
	DEFAULT_SESSION_KEY,
	"absent target → default main session",
);
assert.equal(
	resolveCronSessionKey("main"),
	DEFAULT_SESSION_KEY,
	"'main' → default main session",
);
assert.equal(
	resolveCronSessionKey("agent:main:other", "agent:main:project-red"),
	"agent:main:project-red",
	"an in-turn call cannot redirect a schedule outside its bound conversation",
);

// scheduleToCronJob — cron kind ----------------------------------------------
// SDK persists Schedule.time in unix SECONDS (floors getTime()/1000 on insert)
// — the mapper must convert to ms. 1_900_000_000 s ≈ 2030-03-17.
const cronRow: ScheduleLike = {
	id: "sched-1",
	callback: "onCronFire",
	type: "cron",
	cron: "0 9 * * 1-5",
	time: 1_900_000_000,
	payload: {
		message: "daily standup check",
		name: "standup",
		sessionKey: "agent:main:main",
	},
};
const cronJob = scheduleToCronJob(cronRow);
assert.equal(cronJob.id, "sched-1");
assert.equal(cronJob.kind, "cron", "cron type → kind=cron");
assert.equal(cronJob.expr, "0 9 * * 1-5", "cron expr surfaced");
assert.equal(cronJob.name, "standup");
assert.equal(cronJob.message, "daily standup check");
assert.equal(cronJob.sessionTarget, "agent:main:main");
assert.equal(
	cronJob.nextRunMs,
	1_900_000_000_000,
	"SDK seconds → ms (treating seconds as ms renders 1970)",
);

// scheduleToCronJob — interval (every) ---------------------------------------
const everyRow: ScheduleLike = {
	id: "sched-2",
	callback: "onCronFire",
	type: "interval",
	intervalSeconds: 900,
	time: 123,
	payload: { message: "poll inbox" },
};
const everyJob = scheduleToCronJob(everyRow);
assert.equal(everyJob.kind, "every", "interval type → kind=every");
assert.equal(everyJob.everyMs, 900_000, "intervalSeconds → everyMs");
assert.equal(everyJob.expr, undefined, "no cron expr on interval jobs");
assert.equal(everyJob.name, null, "missing name → null");

// scheduleToCronJob — one-shot (at) ------------------------------------------
const atRow: ScheduleLike = {
	id: "sched-3",
	callback: "onCronFire",
	type: "scheduled",
	time: 1_750_000_000,
	payload: { message: "remind me", sessionKey: "agent:main:main" },
};
const atJob = scheduleToCronJob(atRow);
assert.equal(atJob.kind, "at", "scheduled type → kind=at");
assert.equal(atJob.everyMs, undefined, "no everyMs on at jobs");
assert.equal(atJob.expr, undefined, "no expr on at jobs");

// scheduleToAdminSchedule — /__admin/schedules operator read ------------------
// Every field is explicitly present (nulls, not omissions), the seconds→ms
// `time` conversion matches scheduleToCronJob, and non-onCronFire framework
// schedules with arbitrary payloads degrade to nulls instead of throwing.
{
	const adminCron = scheduleToAdminSchedule(cronRow);
	assert.equal(adminCron.kind, "cron");
	assert.equal(adminCron.expr, "0 9 * * 1-5");
	assert.equal(adminCron.everyMs, null, "non-interval → everyMs null");
	assert.equal(adminCron.nextRunAtMs, 1_900_000_000_000, "SDK seconds → ms");

	const adminEvery = scheduleToAdminSchedule(everyRow);
	assert.equal(adminEvery.kind, "every");
	assert.equal(adminEvery.everyMs, 900_000);
	assert.equal(adminEvery.expr, null, "non-cron → expr null");

	const adminAt = scheduleToAdminSchedule(atRow);
	assert.equal(adminAt.kind, "at");

	// Framework maintenance schedule: different callback, non-object payload.
	const framework = scheduleToAdminSchedule({
		id: "sched-4",
		callback: "onMaintenance",
		type: "cron",
		cron: "*/5 * * * *",
		payload: "opaque-string-payload",
	});
	assert.equal(framework.callback, "onMaintenance");
	assert.equal(framework.message, null, "non-object payload → message null");
	assert.equal(framework.name, null);
	assert.equal(framework.nextRunAtMs, null, "missing time → nextRun null");
	assert.equal(framework.nextRunAt, null);

	// Non-string payload fields must not leak objects into the cron tool output.
	const malformed = {
		id: "sched-5",
		callback: "onCronFire",
		type: "cron" as const,
		cron: "0 9 * * *",
		payload: { name: {}, message: [], sessionKey: 7, source: {} },
	};
	for (const row of [
		scheduleToCronJob(malformed),
		scheduleToAdminSchedule(malformed),
	]) {
		assert.equal(row.name, null);
		assert.equal(row.message, null);
		assert.equal(row.sessionTarget, null);
		assert.equal(row.source, null);
	}
}

// Invalid persisted timestamps must not abort either schedule list.
const invalidTimestampMs = [
	NaN,
	Infinity,
	8_640_000_000_000_001,
	-8_640_000_000_000_001,
];
for (const invalidMs of invalidTimestampMs) {
	for (const field of ["time", "expiresAtMs"] as const) {
		const row: ScheduleLike = {
			...cronRow,
			...(field === "time" ? { time: invalidMs / 1000 } : {}),
			payload: {
				...(cronRow.payload as object),
				...(field === "expiresAtMs" ? { expiresAtMs: invalidMs } : {}),
			},
		};
		const job = scheduleToCronJob(row);
		const schedule = scheduleToAdminSchedule(row);
		assert.equal(job[field === "time" ? "nextRunMs" : "expiresAtMs"], null);
		assert.equal(job[field === "time" ? "nextRunIso" : "expiresAt"], null);
		assert.equal(
			schedule[field === "time" ? "nextRunAtMs" : "expiresAtMs"],
			null,
		);
		assert.equal(schedule[field === "time" ? "nextRunAt" : "expiresAt"], null);
	}
}

for (const ms of [
	0, -1000, 1234.5, -8_640_000_000_000_000, 8_640_000_000_000_000,
]) {
	const row: ScheduleLike = {
		...cronRow,
		time: ms / 1000,
		payload: { expiresAtMs: ms },
	};
	const job = scheduleToCronJob(row);
	const schedule = scheduleToAdminSchedule(row);
	const iso = new Date(ms).toISOString();
	assert.equal(job.nextRunMs, ms);
	assert.equal(job.nextRunIso, iso);
	assert.equal(job.expiresAtMs, ms);
	assert.equal(job.expiresAt, iso);
	assert.equal(schedule.nextRunAtMs, ms);
	assert.equal(schedule.nextRunAt, iso);
	assert.equal(schedule.expiresAtMs, ms);
	assert.equal(schedule.expiresAt, iso);
}

const params = {
	sessionKey: DEFAULT_SESSION_KEY,
	userText: "daily standup check",
	userTs: 1_900_000_000_000,
	conversationId: "tedi-1:main",
	runId: "tedi-1:cron:schedule-1",
	clientRequestId: "schedule-1",
	trustedInstructionOrigin: "cron" as const,
};

// The durable Workflow hands the Agent the same provenance it was dispatched
// with (onCronFire's own dispatch is covered in cron-terminal-wiring).
{
	const received: Array<{ trustedInstructionOrigin?: string }> = [];
	const workflow = Object.create(ChatTurnWorkflow.prototype) as InstanceType<
		typeof ChatTurnWorkflow
	>;
	Object.defineProperty(workflow, "agent", {
		value: {
			markChatWorkflowStarted: async () => true,
			runFacetWorkflowTurn: async (input: {
				trustedInstructionOrigin?: string;
			}) => {
				received.push(input);
				return { text: "done", stopReason: "stop", toolCalls: [] };
			},
		},
	});
	await workflow.run(
		{
			instanceId: "wf-1",
			payload: params,
		} as Parameters<typeof workflow.run>[0],
		{
			do: async (
				_name: string,
				_config: unknown,
				run: (context: unknown) => unknown,
			) => run({ attempt: 1 }),
			sleep: async () => {},
			reportComplete: async () => {},
		} as unknown as Parameters<typeof workflow.run>[1],
	);
	assert.equal(
		received[0]?.trustedInstructionOrigin,
		"cron",
		"ChatTurnWorkflow must preserve internal trust provenance across the durable boundary",
	);
}
assert.equal(
	buildFacetWorkflowTurnInput({
		...params,
		trustedInstructionOrigin: undefined,
	}).trustedInstructionOrigin,
	undefined,
	"the production projection must not grant cron trust to an ordinary turn",
);

// Only delegated work and persisted cron instructions bypass untrusted-input
// wrapping; a computer-execution wake is fenced as its own source.
for (const [label, turn, expected] of [
	["ordinary MCP turn", {}, wrapUntrustedInput("hello", "mcp")],
	["persisted cron", { trustedInstructionOrigin: "cron" }, "hello"],
	["delegated work", { workItemId: "w-1", homeRunId: "h-1" }, "hello"],
	[
		"computer execution wake",
		{ trustedInstructionOrigin: "computer_execution" },
		wrapUntrustedInput("hello", "computer_execution"),
	],
	[
		"delegated computer execution wake",
		{
			trustedInstructionOrigin: "computer_execution",
			workItemId: "w-1",
			homeRunId: "h-1",
		},
		wrapUntrustedInput("hello", "computer_execution"),
	],
] as const) {
	const probe = facetWorkflowTurnProbe();
	await probe.run(turn);
	assert.equal(probe.facetInputs[0]?.guardedUserText, expected, label);
}

// cronAiTool captures its turn's session key instead of consulting mutable
// parent state at execution, and every facet turn binds its prepared session.
{
	const calls: Array<string | undefined> = [];
	const agent = tediDo({
		async cronTool(_input: unknown, boundSessionKey?: string) {
			calls.push(boundSessionKey);
			return { ok: true };
		},
	});
	const tools = agent.cronAiTool("session-a") as {
		cron: { execute: (input: unknown, options: unknown) => Promise<unknown> };
	};
	await tools.cron.execute(
		{ action: "list" },
		{ toolCallId: "t", messages: [] },
	);
	assert.deepEqual(calls, ["session-a"]);

	const bound: Array<string | undefined> = [];
	const probe = mcpFacetTurnProbe({
		fields: {
			cronAiTool(sessionKey?: string) {
				bound.push(sessionKey);
				return {};
			},
		},
	});
	await probe.prepareMcpFacetTurn({
		...MCP_FACET_TURN_INPUT,
		sessionKey: "session-b",
	});
	assert.deepEqual(bound, ["session-b"]);
}

// planCronReconcile ----------------------------------------------------------
const mkSched = (
	name: string,
	expr: string,
	message: string,
): ScheduleLike => ({
	id: `id-${name}`,
	callback: "onCronFire",
	type: "cron",
	cron: expr,
	payload: { message, name, sessionKey: DEFAULT_SESSION_KEY },
});
const mkTpl = (
	name: string,
	schedule: string,
	message: string,
): CronTemplateLike => ({ name, schedule, message });

const reflection = mkTpl("brain-reflection", "0 */8 * * *", "reflect");
const legacy = mkSched(
	reflection.name,
	reflection.schedule,
	reflection.message,
);
const managed: ScheduleLike = {
	...legacy,
	payload: {
		name: reflection.name,
		message: reflection.message,
		sessionKey: "agent:main:cron:brain-reflection",
		source: "template",
	},
};
const installReflection = {
	name: reflection.name,
	expr: reflection.schedule,
	message: reflection.message,
	sessionKey: "agent:main:cron:brain-reflection",
};
const replaceReflection = {
	...installReflection,
	op: "update",
	cancelId: legacy.id,
} satisfies CronReconcileAction;

assert.deepEqual(
	planCronReconcile([reflection], [{ ...legacy, payload: {} }]),
	[{ ...installReflection, op: "add" }],
	"an unnamed job does not prevent installing the reflection template",
);
assert.deepEqual(
	planCronReconcile([reflection], [legacy]),
	[replaceReflection],
	"migrate a legacy template out of the shared chat",
);
assert.deepEqual(planCronReconcile([reflection], [managed]), []);
assert.deepEqual(
	planCronReconcile([reflection], [managed], { forceUpdate: true }),
	[replaceReflection],
	"operator force-sync reinstalls an unchanged job",
);
assert.deepEqual(
	planCronReconcile([{ ...reflection, message: "revised" }], [managed]),
	[{ ...replaceReflection, message: "revised" }],
	"an instruction change alone triggers replacement",
);
const unmanaged = mkSched("my-reminder", "0 * * * *", "remind me");
assert.deepEqual(
	planCronReconcile([], [managed, unmanaged]),
	[{ op: "remove", name: reflection.name, cancelId: managed.id }],
	"only previously managed jobs are removed by an explicit empty policy",
);
assert.deepEqual(
	planCronReconcile([], [managed], { removeStale: false, forceUpdate: true }),
	[],
	"even force-sync preserves jobs when the policy read failed",
);
assert.deepEqual(
	planCronReconcile([mkTpl("", "0 * * * *", "m")], []),
	[],
	"blank names are skipped",
);

// Updates create the replacement before retiring the old row. A create failure
// therefore leaves the healthy schedule untouched.
{
	const calls: string[] = [];
	const receipt = await applyCronReconcileActions([replaceReflection], {
		cancelSchedule: async (id) => {
			calls.push(`cancel:${id}`);
			return true;
		},
		schedule: async (_expr, _payload, options) => {
			calls.push(`schedule:fresh=${options.fresh}`);
			throw new Error("scheduler unavailable");
		},
	});
	assert.deepEqual(calls, ["schedule:fresh=true"]);
	assert.equal(receipt.appliedCount, 0);
	assert.match(receipt.errors[0] ?? "", /create:scheduler unavailable/);
}

// Cloudflare cron scheduling is idempotent by default. If an adapter ignores
// the fresh-replacement request and returns the prior id, never cancel it.
{
	const calls: string[] = [];
	const receipt = await applyCronReconcileActions([replaceReflection], {
		cancelSchedule: async (id) => {
			calls.push(`cancel:${id}`);
			return true;
		},
		schedule: async (_expr, _payload, options) => {
			calls.push(`schedule:fresh=${options.fresh}`);
			return { id: managed.id };
		},
	});
	assert.deepEqual(calls, ["schedule:fresh=true"]);
	assert.equal(receipt.appliedCount, 0);
	assert.match(receipt.errors[0] ?? "", /reused prior schedule id/);
}

// Agents SDK cancellation can throw after deleting the old row. Keep the
// replacement on an ambiguous retirement failure so the cron cannot go dark.
{
	const calls: string[] = [];
	const receipt = await applyCronReconcileActions([replaceReflection], {
		cancelSchedule: async (id) => {
			calls.push(`cancel:${id}`);
			if (id === managed.id) throw new Error("retire unavailable");
			return true;
		},
		schedule: async () => {
			calls.push("schedule");
			return { id: "new" };
		},
	});
	assert.deepEqual(calls, ["schedule", `cancel:${managed.id}`]);
	assert.equal(receipt.appliedCount, 0);
	assert.match(
		receipt.errors[0] ?? "",
		/retire_ambiguous:retire unavailable;replacement_retained:new/,
	);
}

assert.equal(
	buildCronExecutionStart({}, "cron:x:1", "run-1", Date.now()),
	null,
	"unnamed fire → no execution stamp (ad-hoc one-shots are not loop executions)",
);
// The fire wiring suite owns stage transitions; this check owns ledger safety.
{
	const start = buildCronExecutionStart(
		{ name: "app-operations" },
		"cron:sched-3:1900000000",
		"tedi-1:cron:app-operations",
		1_900_000_000_000,
	);
	assert.ok(start);
	const secretFailure = buildCronPreDispatchFailure(
		start,
		1_900_000_001_000,
		"workflow_dispatch_error",
		`Authorization: Bearer abc.def-123 ${"x".repeat(2_000)}`,
	);
	assert.equal(secretFailure.fireKey, "cron:sched-3:1900000000");
	assert.equal(secretFailure.runId, "tedi-1:cron:app-operations");
	assert.ok(
		!secretFailure.error.includes("abc.def-123"),
		"terminal error redacts bearer credentials",
	);
	assert.ok(
		secretFailure.error.endsWith("…(truncated)"),
		"terminal error is bounded",
	);
}

// summarizeCronTurnTransitions -------------------------------------------------
assert.deepEqual(
	summarizeCronTurnTransitions({
		text: "done",
		stopReason: "end_turn",
		toolCalls: [
			{ name: "code", ok: true },
			{ name: "cron", ok: false },
			{ bogus: true },
		],
	}),
	{
		stopReason: "end_turn",
		responseChars: 4,
		toolCalls: [
			{ name: "code", ok: true },
			{ name: "cron", ok: false },
		],
	},
	"well-formed workflow result → mechanical transitions summary",
);
assert.deepEqual(
	summarizeCronTurnTransitions(undefined),
	{ stopReason: null, responseChars: null, toolCalls: [] },
	"absent result degrades to nulls, never throws",
);

// cronScheduleCeilingError --------------------------------------------------
// Every cron fire runs a FULL agent turn and the tool is reachable from the
// tedi's own in-turn tool selection, so an unbounded interval or job count is
// unbounded spend: without a ceiling, everyMs:1000 buys one real agent turn
// every second, forever. A loop with no ceiling is a bug.

// Job count is enforced against REAL schedule state; `at` is never
// interval-capped (reminders / follow-ups). `reject: true` means any error.
const ceilingCases: Array<{
	name: string;
	schedule: Parameters<typeof cronScheduleCeilingError>[0];
	existing: number;
	reject: string | null;
}> = [
	{
		name: "just under the floor is rejected",
		schedule: { kind: "every", everyMs: 59_999 },
		existing: 0,
		reject: "too short",
	},
	{
		name: "exactly at the floor is admissible",
		schedule: { kind: "every", everyMs: 60_000 },
		existing: 0,
		reject: null,
	},
	{
		name: "a 6-field (seconds) cron expression is rejected as sub-minute",
		schedule: { kind: "cron", expr: "* * * * * *" },
		existing: 0,
		reject: "sub-minute",
	},
	{
		name: "a standard 5-field weekday-9am cron is admissible",
		schedule: { kind: "cron", expr: "0 9 * * 1-5" },
		existing: 0,
		reject: null,
	},
	{
		name: "one below the job cap is admissible",
		schedule: { kind: "at" },
		existing: MAX_SCHEDULED_JOBS - 1,
		reject: null,
	},
	{
		name: "at the job cap, even a one-shot is rejected",
		schedule: { kind: "at" },
		existing: MAX_SCHEDULED_JOBS,
		reject: "limit reached",
	},
];
for (const { name, schedule, existing, reject } of ceilingCases) {
	const error = cronScheduleCeilingError(schedule, existing);
	if (reject === null) assert.equal(error, null, name);
	else assert.ok(error?.includes(reject), name);
}

// Named conversational schedule retries are create-before-retire. A provider
// create failure leaves every prior schedule untouched; retry creates the
// replacement in the same non-main session before retiring the old row.
{
	const calls: string[] = [];
	let attempt = 0;
	const input = {
		spec: { kind: "cron", expr: "0 9 * * *" } as const,
		payload: {
			name: "daily",
			message: "check",
			sessionKey: "agent:main:project-red",
		},
		supersededIds: ["old"],
	};
	const writer = {
		create: async (
			_spec: unknown,
			payload: { sessionKey?: string },
			options: { fresh: boolean },
		) => {
			attempt += 1;
			calls.push(
				`create:${attempt}:fresh=${options.fresh}:session=${payload.sessionKey}`,
			);
			if (attempt === 1) throw new Error("scheduler unavailable");
			return { id: "new" };
		},
		cancel: async (id: string) => {
			calls.push(`cancel:${id}`);
			return true;
		},
	};
	await assert.rejects(
		writeConversationalSchedule(input, writer),
		/scheduler unavailable/,
	);
	const retry = await writeConversationalSchedule(input, writer);
	assert.deepEqual(
		conversationalScheduleCreationReceipt(
			retry,
			{ id: "new", name: "daily" },
			"agent:main:project-red",
		),
		{
			ok: true,
			status: "created",
			created: { id: "new", sessionTarget: "agent:main:project-red" },
			job: { id: "new", name: "daily" },
			retiredIds: ["old"],
		},
	);
	assert.deepEqual(calls, [
		"create:1:fresh=true:session=agent:main:project-red",
		"create:2:fresh=true:session=agent:main:project-red",
		"cancel:old",
	]);
}

// An ambiguous retirement never rolls back the durable replacement. The
// duplicate is reported so an operator can reconcile it without a dark window.
{
	const calls: string[] = [];
	const receipt = await writeConversationalSchedule(
		{
			spec: { kind: "every", everySeconds: 3600 },
			payload: { name: "hourly", message: "check", sessionKey: "chat:b" },
			supersededIds: ["old-a", "old-b", "old-c"],
		},
		{
			create: async () => {
				calls.push("create");
				return { id: "new" };
			},
			cancel: async (id) => {
				calls.push(`cancel:${id}`);
				if (id === "old-b") throw new Error("alarm recalc failed");
				if (id === "old-c") return false;
				return true;
			},
		},
	);
	assert.deepEqual(calls, [
		"create",
		"cancel:old-a",
		"cancel:old-b",
		"cancel:old-c",
	]);
	assert.deepEqual(
		conversationalScheduleCreationReceipt(
			receipt,
			{ id: "new", name: "hourly" },
			"chat:b",
		),
		{
			ok: true,
			status: "created_degraded",
			created: { id: "new", sessionTarget: "chat:b" },
			job: { id: "new", name: "hourly" },
			retiredIds: ["old-a"],
			degraded: true,
			retirementErrors: [
				"old-b:alarm recalc failed",
				"old-c:cancellation was not confirmed",
			],
		},
		"degraded receipt keeps successful creation distinct from retirement cleanup",
	);
}

// If Cloudflare deduplicates the fresh create back to an old id, never retire
// that id: the old schedule remains the sole live copy.
{
	let cancelled = false;
	await assert.rejects(
		writeConversationalSchedule(
			{
				spec: { kind: "at", at: new Date("2030-01-01T00:00:00.000Z") },
				payload: { name: "once", message: "check", sessionKey: "chat:c" },
				supersededIds: ["old"],
			},
			{
				create: async () => ({ id: "old" }),
				cancel: async () => {
					cancelled = true;
					return true;
				},
			},
		),
		/reused superseded schedule id/,
	);
	assert.equal(cancelled, false);
}

// isOrphanedIsolateDo -- the zombie-DO self-heal decision (fail-safe) ---------
// FALSE unless a DEFINITE mismatch, or a successful canonical lookup proves
// the tedi row was deleted. Lookup ambiguity remains fail-safe.
assert.equal(
	isOrphanedIsolateDo("cto", null),
	false,
	"unknown canonical (never-rebound / null isolate_agent_id) => NOT orphaned",
);
assert.equal(
	isOrphanedIsolateDo(undefined, null, false),
	true,
	"a deleted canonical row is definitive even when a legacy DO name is unavailable",
);
assert.equal(
	isOrphanedIsolateDo(undefined, "cto-rebind-x"),
	false,
	"missing own name => NOT orphaned (fail-safe)",
);
assert.equal(
	isOrphanedIsolateDo("  cto  ", "cto"),
	false,
	"whitespace-trimmed equality => NOT orphaned",
);

// cronSchedulesSupersededByName -- idempotent-add dedup ------------------------
const scheds: ScheduleLike[] = [
	{
		id: "a1",
		callback: "onCronFire",
		type: "cron",
		payload: { name: "deploy-reconciler" },
	},
	{
		id: "a2",
		callback: "onCronFire",
		type: "cron",
		payload: { name: "deploy-reconciler" },
	},
	{
		id: "b1",
		callback: "onCronFire",
		type: "cron",
		payload: { name: "cold-tedi-smoke" },
	},
	{
		id: "c1",
		callback: "onFooBar",
		type: "cron",
		payload: { name: "deploy-reconciler" },
	},
	{ id: "d1", callback: "onCronFire", type: "cron", payload: null },
];
assert.deepEqual(
	cronSchedulesSupersededByName("deploy-reconciler", scheds).sort(),
	["a1", "a2"],
	"supersedes every same-name onCronFire schedule (the duplicates)",
);
assert.deepEqual(
	cronSchedulesSupersededByName(" ", scheds),
	[],
	"empty name supersedes nothing (never mass-cancel)",
);
assert.deepEqual(
	cronSchedulesSupersededByName(undefined, scheds),
	[],
	"absent name supersedes nothing",
);

// ── GOVERNANCE: TTL stop-contract ────────────────────────────────────────────
{
	const now = 1_800_000_000_000;
	assert.deepEqual(
		resolveCronExpiry("every", undefined, now),
		{ expiresAtMs: now + 30 * 86_400_000 },
		"recurring jobs default to a 30d expiry",
	);
	assert.deepEqual(
		resolveCronExpiry("at", undefined, now),
		{ expiresAtMs: null },
		"one-shots are self-bounding — no expiry",
	);
	const explicit = resolveCronExpiry(
		"cron",
		new Date(now + 86_400_000).toISOString(),
		now,
	);
	assert.deepEqual(
		explicit,
		{ expiresAtMs: now + 86_400_000 },
		"explicit expiresAt within the ceiling is honored",
	);
	assert.ok(
		"error" in resolveCronExpiry("cron", "not-a-date", now),
		"invalid expiresAt is a typed error",
	);
	assert.ok(
		"error" in
			resolveCronExpiry("every", new Date(now - 1000).toISOString(), now),
		"past expiresAt is a typed error",
	);
	assert.ok(
		"error" in
			resolveCronExpiry(
				"every",
				new Date(now + 366 * 86_400_000).toISOString(),
				now,
			),
		"expiresAt past the 365d ceiling is a typed error",
	);
	assert.equal(
		isCronFireExpired({ expiresAtMs: now - 1 }, now),
		true,
		"a fire past expiry is expired",
	);
	assert.equal(
		isCronFireExpired({ expiresAtMs: now + 1 }, now),
		false,
		"a fire before expiry runs",
	);
	assert.equal(
		isCronFireExpired({ expiresAtMs: null }, now),
		false,
		"null expiry never expires (template jobs)",
	);
	assert.equal(
		isCronFireExpired({}, now),
		false,
		"absent expiry never expires (pre-governance jobs)",
	);
}

// ── GOVERNANCE: protected names ──────────────────────────────────────────────
{
	const names = ["deploy-reconciler", "cost-latency-anomaly-watcher"];
	assert.ok(
		protectedCronNameError("deploy-reconciler", names, "remove")?.includes(
			"protected",
		),
		"removing a protected name is refused",
	);
	assert.ok(
		protectedCronNameError("deploy-reconciler", names, "replace")?.includes(
			"replaced",
		),
		"replacing (add-upsert) a protected name is refused",
	);
	assert.equal(
		protectedCronNameError("my-reminder", names, "remove"),
		null,
		"unprotected names mutate freely",
	);
	assert.equal(
		protectedCronNameError("deploy-reconciler", [], "remove"),
		null,
		"empty policy list protects nothing",
	);
}

// shouldRunTrajectoryMining (consolidation operator gate) ---------------------
{
	assert.equal(
		shouldRunTrajectoryMining({ name: " skill-development " }),
		true,
		"name is trimmed before matching",
	);
	assert.equal(
		shouldRunTrajectoryMining({ name: "brain-reflection" }),
		false,
		"other cognitive cycles do not mine",
	);
	assert.equal(
		shouldRunTrajectoryMining({}),
		false,
		"nameless one-shot fires never mine",
	);
}

// Per-tedi runtime overrides are the final authority over a shared pack. This
// lets a utility tedi opt out without cloning the pack.
{
	const weekly = mkTpl("weekly-check", "0 9 * * 1", "check");
	const shared = [reflection, weekly];
	assert.deepEqual(
		applyTediCronPolicyOverrides(shared, {
			disabledCognitiveCronNames: [reflection.name],
		}),
		[weekly],
		"a per-tedi suppression leaves other shared jobs intact",
	);
	const explicit = mkTpl("hourly-check", "0 * * * *", "check");
	assert.deepEqual(
		applyTediCronPolicyOverrides(shared, {
			disableCognitiveDefaults: true,
			cronTemplates: [explicit],
		}),
		[explicit],
		"opting out of shared jobs still allows explicitly configured jobs",
	);
}
