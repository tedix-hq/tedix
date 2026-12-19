import { RpcCallError } from "@tedix/api-client/internal";
import assert from "node:assert/strict";
import {
	reconcileWorkflowOnce,
	WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS,
} from "./workflow-terminal-reconciliation";
import { hasPendingComputerExecutions } from "./computer-workflow-continuation";
import {
	type DelegatedWorkLeaseDeps,
	withDelegatedWorkLease,
} from "./delegated-work-lease";
import { delegatedWorkLeaseTerminalKey } from "./delegated-work-lease-keys";
import {
	DELEGATED_WORK_LEASE_RENEWAL_DEADLINE_MS,
	DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS,
	type DelegatedWorkLeaseRenewal,
	renewDelegatedWorkLease,
	observeDelegatedWorkLeaseWorkflow,
	validateDelegatedWorkLeaseWorkflow,
} from "./delegated-work-lease-renewal";

type LeaseClient = NonNullable<
	Awaited<ReturnType<DelegatedWorkLeaseDeps["getClient"]>>
>;

const input = {
	runId: "run-1",
	sessionKey: "agent:main:main",
	workItemId: "work-1",
	homeRunId: "home-1",
};
const RENEWAL_KEY = "workleaserenew:run-1";
const nativeInput = { ...input, workflowInstanceId: "native-1" };
/** The production Work Attempt lease this renewal has to stay ahead of. */
const LEASE_MS = 300_000;
const INTERVAL_MS = DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS * 1000;

// Drive the alarm separately from the turn, using the same durable storage.
function fixture(reconcile?: (workflowInstanceId: string) => Promise<boolean>) {
	const rows = new Map<string, unknown>();
	let canceled = false;
	let settled = false;
	let heartbeats = 0;
	let lists = 0;
	let reject = false;
	let clientAvailable = true;
	let now = 0;
	let leaseExpiresAt = LEASE_MS;
	let armed: number | null = null;
	const attempts = [
		{
			id: "attempt-1",
			workItemId: "work-1",
			heartbeatAt: "2026-09-19T21:59:00Z",
			runId: "run-1",
			executorType: "tedi",
			executorId: "cto",
			runtimeState: "running",
			finishedAt: null as string | null,
		},
	];
	const storage = {
		get: async (key: string) => rows.get(key),
		put: async (key: string, value: unknown) => {
			rows.set(key, value);
		},
		delete: async (key: string) => rows.delete(key),
	} as unknown as Pick<DurableObjectStorage, "get" | "put" | "delete">;
	const client = {
		listWorkAttempts: async () => {
			lists++;
			return { data: attempts, nextCursor: null };
		},
		heartbeatWorkAttempt: async (binding: { attemptId: string }) => {
			assert.equal(binding.attemptId, "attempt-1");
			assert.ok(
				rows.has("worklease:run-1"),
				"persist the fence before renewal",
			);
			if (reject || now >= leaseExpiresAt) throw new Error("STALE_ATTEMPT");
			heartbeats++;
			leaseExpiresAt = now + LEASE_MS;
			return attempts[0];
		},
	} as unknown as LeaseClient;
	const getClient = async () => (clientAvailable ? client : null);
	const deps: DelegatedWorkLeaseDeps = {
		storage,
		getClient,
		tediId: "cto",
		isSettled: () => settled,
		assertActive: async () => {
			if (canceled) throw new Error("canceled");
		},
		arm: async () => {
			armed = DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS;
		},
		now: () => now,
	};
	const renew = () =>
		renewDelegatedWorkLease(input.runId, {
			storage,
			getClient,
			validateWorkflow: (record) =>
				validateDelegatedWorkLeaseWorkflow(record, { storage }),
			observeWorkflow: reconcile
				? (record) =>
						observeDelegatedWorkLeaseWorkflow(record, { storage, reconcile })
				: undefined,
			isSettled: () => settled,
			assertActive: async () => {
				if (rows.has("wfcancel:run-1")) throw new Error("canceled");
			},
			cancel: async (_runId, reason) => {
				canceled = true;
				rows.set("wfcancel:run-1", reason ?? true);
			},
			rearm: async (delaySeconds) => {
				armed = delaySeconds;
			},
			now: () => now,
		});
	const tick = () => {
		assert.ok(armed && armed > 0, "an alarm must be armed to fire");
		now += armed * 1000;
		armed = null;
		return renew();
	};
	return {
		deps,
		rows,
		attempts,
		client,
		tick,
		renew,
		startPending: (run: Parameters<typeof withDelegatedWorkLease>[0] = input) =>
			withDelegatedWorkLease(
				run,
				{ ...deps, keepRenewal: () => true },
				async () => "pending",
			),
		get heartbeats() {
			return heartbeats;
		},
		get lists() {
			return lists;
		},
		get canceled() {
			return canceled;
		},
		get armed() {
			return armed;
		},
		get now() {
			return now;
		},
		set reject(value: boolean) {
			reject = value;
		},
		set settled(value: boolean) {
			settled = value;
		},
		set clientAvailable(value: boolean) {
			clientAvailable = value;
		},
		set now(value: number) {
			now = value;
		},
	};
}

// A quiet turn survives two lease windows without the original invocation.
{
	const f = fixture();
	const started = Promise.withResolvers<void>();
	void withDelegatedWorkLease(input, f.deps, () => {
		started.resolve();
		return new Promise<never>(() => {});
	}).catch(started.reject);
	await started.promise;
	while (f.now < 2 * LEASE_MS) assert.equal(await f.tick(), true);
	assert.equal(f.armed, DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS);
	assert.equal(
		await withDelegatedWorkLease(input, f.deps, async () => "quiet answer"),
		"quiet answer",
	);
	assert.equal(f.lists, 1, "reuse the retained attempt across the whole gap");
	const heartbeats = f.heartbeats;
	assert.equal(await f.tick(), false, "a stray alarm stops after the answer");
	assert.equal(
		f.heartbeats,
		heartbeats,
		"a stray alarm cannot renew authority",
	);
}

// A THROWN turn is a re-drive, not an ending. The `facet-turn` step retry backs
// off up to 240s against a 300s lease, so renewal must survive the gap.
{
	const f = fixture();
	await assert.rejects(
		withDelegatedWorkLease(input, f.deps, async () => {
			throw new Error("tool failed");
		}),
		/tool failed/,
	);
	assert.equal(await f.tick(), true, "renew across workflow retry backoff");
	assert.equal(f.heartbeats, 2);
	// The retained binding is never rebound, even after a failed attempt.
	f.reject = true;
	f.attempts[0]!.id = "replacement";
	await assert.rejects(
		withDelegatedWorkLease(input, f.deps, async () =>
			assert.fail("stale execution must not start"),
		),
		/STALE_ATTEMPT/,
	);
	assert.deepEqual(
		f.rows.get("worklease:run-1"),
		{ workItemId: "work-1", attemptId: "attempt-1" },
		"never rebind to a replacement",
	);
	assert.equal(
		f.rows.has(RENEWAL_KEY),
		false,
		"stop renewing an Attempt that is gone",
	);
}

// Regression: the Attempt is settled at the run's second-to-last step, so it
// is terminal while the turn is still composing the reply that reports the
// outcome. The next
// renewal 409s. That MUST NOT be read as lease loss: writing the durable
// `wfcancel:<runId>` tombstone there denied the run's own final inference
// ("Chat inference denied for canceled or stopped run") and settled completed
// work with zero assistant output.
{
	const f = fixture();
	let finish!: () => void;
	const composing = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const running = withDelegatedWorkLease(input, f.deps, async () => {
		await composing;
		return "final answer";
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
	// The settlement lands between two renewals.
	f.attempts[0]!.runtimeState = "failed";
	f.attempts[0]!.finishedAt = "2026-09-17T21:32:58.183Z";
	f.reject = true;
	await f.tick();
	assert.equal(f.canceled, false, "self-settlement must not fence the run");
	assert.equal(f.armed, null, "stop renewing a settled Attempt");
	assert.equal(f.rows.has(RENEWAL_KEY), false);
	finish();
	assert.equal(await running, "final answer");
}

// An unavailable platform client is not evidence about authority: re-arm rather
// than fence a turn over a transient binding failure.
{
	const f = fixture();
	await f.startPending();
	f.clientAvailable = false;
	assert.equal(await f.tick(), true);
	f.clientAvailable = true;
	assert.equal(await f.tick(), true, "renewal resumes when the client returns");
	assert.equal(f.heartbeats, 2);
	assert.equal(f.canceled, false);
}

// Every ordinary ending stops the alarm from inside the tick: a settled turn, a
// cancelled run, and the deadline backstop for a run whose dispatch vanished.
{
	for (const ending of ["settled", "canceled", "deadline"] as const) {
		const f = fixture();
		await f.startPending();
		if (ending === "settled") f.settled = true;
		if (ending === "canceled") {
			// A kernel cancel already wrote the fence; do not write a second one.
			f.rows.set("wfcancel:run-1", true);
		}
		if (ending === "deadline")
			f.now = DELEGATED_WORK_LEASE_RENEWAL_DEADLINE_MS - INTERVAL_MS;
		const before = f.heartbeats;
		assert.equal(
			await f.tick(),
			false,
			`${ending}: cancel the native interval`,
		);
		assert.equal(f.heartbeats, before, `${ending}: stop heartbeating`);
		assert.equal(f.armed, null, `${ending}: stop re-arming`);
		assert.equal(f.rows.has(RENEWAL_KEY), false, `${ending}: release`);
		assert.equal(f.canceled, false, `${ending}: no new fence`);
	}
}

// Entry is still the authority check: an expired Attempt must not execute, and a
// run with no Work Item is not leased at all.
{
	const f = fixture();
	f.now = LEASE_MS + 1;
	await assert.rejects(
		withDelegatedWorkLease(input, f.deps, async () =>
			assert.fail("expired execution must not start"),
		),
		/STALE_ATTEMPT/,
	);
	assert.equal(f.heartbeats, 0);
	assert.equal(f.armed, null, "never arm renewal for an Attempt that is gone");
	assert.equal(
		await withDelegatedWorkLease(
			{ runId: "direct", sessionKey: input.sessionKey },
			f.deps,
			async () => "direct",
		),
		"direct",
	);
}

// The binding lookup pages the Attempt list.
{
	const f = fixture();
	let page = 0;
	const matching = await f.client.listWorkAttempts({ workItemId: "work-1" });
	f.client.listWorkAttempts = async ({ cursor }) => {
		page++;
		if (!cursor) return { data: [], nextCursor: { at: "older", id: "cursor" } };
		assert.equal(cursor.id, "cursor");
		return matching;
	};
	await withDelegatedWorkLease(input, f.deps, async () => "found");
	assert.equal(page, 2);
}

// A computer wait keeps renewal after returning and across continuations.
{
	const f = fixture();
	const pending = {
		text: "",
		stopReason: "computer_pending",
		pendingComputerExecutions: ["exec-1"],
	};
	const deps = { ...f.deps, keepRenewal: hasPendingComputerExecutions };
	await withDelegatedWorkLease(input, deps, async () => pending);
	const first = f.rows.get(RENEWAL_KEY) as DelegatedWorkLeaseRenewal;
	assert.equal(await f.tick(), true);
	await withDelegatedWorkLease(
		input,
		{ ...deps, requireActiveAttempt: true },
		async () => pending,
	);
	assert.equal(
		(f.rows.get(RENEWAL_KEY) as DelegatedWorkLeaseRenewal).armedAt,
		first.armedAt,
	);
	await withDelegatedWorkLease(input, deps, async () => ({
		text: "done",
		stopReason: "stop",
	}));
	assert.equal(f.rows.has(RENEWAL_KEY), false);
}

// A long native wait can outlive the bounded terminal watchdog, then die
// without its SDK callback. The recurring lease still observes its exact ID.
{
	const observed: string[] = [];
	let terminal = false;
	const f = fixture(async (workflowInstanceId) => {
		observed.push(workflowInstanceId);
		if (!terminal) {
			if (observed.length === 1) throw new Error("native lookup unavailable");
			return false;
		}
		f.rows.set(delegatedWorkLeaseTerminalKey(input.runId), {
			workflowInstanceId,
		});
		throw new Error("assistant storage unavailable");
	});
	f.rows.set("wfctx:native-1", input);
	await f.startPending(nativeInput);
	for (let i = 0; i < WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS + 2; i++)
		assert.equal(await f.tick(), true);
	assert.ok(observed.length > WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS);
	terminal = true;
	assert.equal(
		await f.tick(),
		false,
		"terminal decision survives failed assistant persistence",
	);
	assert.deepEqual(
		new Set(observed),
		new Set([nativeInput.workflowInstanceId]),
	);
	assert.equal(f.lists, 1, "native observation adds no Work list queries");
	await assert.rejects(
		withDelegatedWorkLease(nativeInput, f.deps, async () =>
			assert.fail("terminal Workflow cannot replay"),
		),
		{ message: "Delegated workflow is terminal" },
	);
}

for (const field of ["runId", "workItemId", "sessionKey"] as const) {
	let nativeCalls = 0;
	const f = fixture(async () => {
		nativeCalls++;
		return false;
	});
	await f.startPending(nativeInput);
	f.rows.set("wfctx:native-1", { ...input, [field]: "foreign" });
	const before = f.heartbeats;
	assert.equal(await f.tick(), false);
	assert.equal(nativeCalls, 0);
	assert.equal(f.heartbeats, before);
	assert.equal(
		f.rows.get("wfcancel:run-1"),
		"delegated_workflow_identity_changed: run=run-1 workflow=native-1 attempt=attempt-1 work=work-1",
	);
	assert.deepEqual(f.rows.get("worklease:run-1"), {
		workItemId: "work-1",
		attemptId: "attempt-1",
	});
}

for (const mapping of [undefined, "native-missing"]) {
	let nativeCalls = 0;
	const f = fixture(async () => {
		nativeCalls++;
		return true;
	});
	await f.startPending({ ...input, workflowInstanceId: mapping });
	assert.equal(
		await f.tick(),
		true,
		"missing legacy context is not a terminal outcome",
	);
	assert.equal(nativeCalls, 0);
}

{
	const f = fixture();
	await f.startPending(nativeInput);
	const before = f.heartbeats;
	await assert.rejects(
		withDelegatedWorkLease(
			{ ...input, workflowInstanceId: "foreign" },
			f.deps,
			async () => "replay",
		),
		/mapping changed/,
	);
	assert.equal(f.heartbeats, before);
	assert.equal(
		(f.rows.get(RENEWAL_KEY) as DelegatedWorkLeaseRenewal).workflowInstanceId,
		"native-1",
	);
}

// Terminal settlement can race an entry heartbeat or scheduler RPC. The final
// fence must win without replaying the operation or leaving renewed authority.
for (const boundary of ["heartbeat", "arm"] as const) {
	const f = fixture();
	const waiting = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const pause = async () => {
		waiting.resolve();
		await resume.promise;
	};
	const client = {
		...f.client,
		heartbeatWorkAttempt: async (
			...args: Parameters<LeaseClient["heartbeatWorkAttempt"]>
		) => {
			const result = await f.client.heartbeatWorkAttempt(...args);
			if (boundary === "heartbeat") await pause();
			return result;
		},
	};
	const running = withDelegatedWorkLease(
		nativeInput,
		{
			...f.deps,
			getClient: async () => client,
			arm: async () => {
				await f.deps.arm();
				if (boundary === "arm") await pause();
			},
		},
		async () => assert.fail("terminal settlement must block the operation"),
	);
	await waiting.promise;
	f.rows.set(delegatedWorkLeaseTerminalKey(input.runId), {
		workflowInstanceId: "native-1",
	});
	resume.resolve();
	await assert.rejects(running, { message: "Delegated workflow is terminal" });
	assert.equal(f.rows.has(RENEWAL_KEY), false);
}

{
	const pending = new Map<string, Promise<boolean>>();
	let restarts = 0;
	const result = Promise.withResolvers<boolean>();
	const native = () => {
		restarts++;
		return result.promise;
	};
	const watchdog = reconcileWorkflowOnce(pending, "native-1", native);
	const lease = reconcileWorkflowOnce(pending, "native-1", native);
	assert.equal(
		restarts,
		1,
		"overlapping observers cannot restart the same Workflow twice",
	);
	assert.equal(
		await reconcileWorkflowOnce(pending, "unrelated", async () => true),
		true,
	);
	result.resolve(false);
	assert.deepEqual(await Promise.all([watchdog, lease]), [false, false]);
	await assert.rejects(
		reconcileWorkflowOnce(pending, "native-1", async () => {
			throw new Error("lookup");
		}),
		/lookup/,
	);
	assert.equal(
		await reconcileWorkflowOnce(pending, "native-1", async () => true),
		true,
	);
}

{
	let nativeCalls = 0;
	const f = fixture(async () => {
		nativeCalls++;
		return true;
	});
	f.rows.set("wfctx:native-1", input);
	await f.startPending(nativeInput);
	f.attempts[0]!.runtimeState = "expired";
	f.attempts[0]!.finishedAt = "2026-09-19T22:00:00Z";
	f.client.heartbeatWorkAttempt = async () => {
		throw staleHeartbeat();
	};
	assert.equal(await f.tick(), false);
	assert.equal(
		nativeCalls,
		0,
		"expired original authority cannot reconcile or restart native work",
	);
	assert.equal(
		f.rows.get("wfcancel:run-1"),
		"delegated_work_authority_lost: run=run-1 attempt=attempt-1 work=work-1 state=expired",
	);
	assert.equal(f.rows.has(RENEWAL_KEY), false);
}

function staleHeartbeat(
	overrides: { path?: string; status?: number; detail?: string } = {},
) {
	return new RpcCallError(
		overrides.path ?? "workItems/heartbeatAttempt",
		overrides.status ?? 409,
		overrides.detail ??
			JSON.stringify({
				json: {
					code: "CONFLICT",
					message:
						"STALE_ATTEMPT: Attempt attempt-1 is no longer authoritative",
				},
			}),
		"Conflict",
		undefined,
	);
}

async function lostAuthorityCase(options: {
	error?: Error;
	row?: Partial<ReturnType<typeof fixture>["attempts"][number]> | null;
	readError?: boolean;
	terminal?: boolean;
	finalReply?: boolean;
}) {
	const f = fixture();
	await f.startPending();
	let reads = 0;
	const error = options.error ?? staleHeartbeat();
	const row =
		options.row === null
			? null
			: {
					...f.attempts[0],
					runtimeState: "failed",
					finishedAt: "2026-09-19T22:00:00Z",
					...options.row,
				};
	f.client.heartbeatWorkAttempt = async () => {
		throw error;
	};
	f.client.listWorkAttempts = async () => {
		reads++;
		if (options.readError) throw new Error("read unavailable");
		return { data: row ? [row] : [], nextCursor: null } as Awaited<
			ReturnType<LeaseClient["listWorkAttempts"]>
		>;
	};
	const run = withDelegatedWorkLease(
		input,
		{ ...f.deps, requireActiveAttempt: !options.finalReply },
		async () =>
			options.finalReply
				? "final reply"
				: assert.fail("entry must fail closed"),
	);
	if (options.finalReply) {
		assert.equal(await run, "final reply");
	} else {
		await assert.rejects(
			run,
			options.terminal
				? {
						message: `delegated_work_authority_lost: run=run-1 attempt=attempt-1 work=work-1 state=${row?.runtimeState}`,
					}
				: (actual: unknown) => actual === error,
		);
	}
	if (options.terminal || options.finalReply)
		assert.equal(await f.tick(), false, "stop renewing the terminal Attempt");
	return reads;
}

const typedConflict = (attemptId: string) =>
	staleHeartbeat({
		detail: JSON.stringify({
			json: {
				code: "CONFLICT",
				data: { reason: "STALE_ATTEMPT", attemptId, retryable: false },
			},
		}),
	});
assert.equal(
	await lostAuthorityCase({
		error: typedConflict("attempt-1"),
		terminal: true,
	}),
	1,
);
assert.equal(await lostAuthorityCase({ error: typedConflict("other") }), 0);

for (const runtimeState of ["finished", "failed", "expired", "cancelled"]) {
	assert.equal(
		await lostAuthorityCase({ row: { runtimeState }, terminal: true }),
		1,
	);
}
for (const runtimeState of ["finished", "failed"]) {
	assert.equal(
		await lostAuthorityCase({
			row: { runtimeState },
			finalReply: true,
		}),
		1,
	);
}

for (const error of [
	new Error(staleHeartbeat().message), // local class identity cannot be reconstructed from text
	staleHeartbeat({ status: 400 }),
	new Error("request timed out"),
	staleHeartbeat({ status: 429 }),
	staleHeartbeat({ path: "workItems/settleAttempt" }),
	staleHeartbeat({ detail: 'truncated {"json":' }),
	staleHeartbeat({
		detail: JSON.stringify({
			json: { code: "CONFLICT", message: "another conflict" },
		}),
	}),
	staleHeartbeat({
		detail: JSON.stringify({
			json: {
				code: "CONFLICT",
				message: "STALE_ATTEMPT: Attempt other is no longer authoritative",
			},
		}),
	}),
]) {
	assert.equal(await lostAuthorityCase({ error }), 0);
}
for (const row of [
	null,
	{ id: "different-attempt" },
	{ workItemId: "different-work" },
	{ runId: "different-run" },
	{ executorType: "user" },
	{ executorId: "different-tedi" },
	{ finishedAt: null },
	{ runtimeState: "waiting" },
]) {
	assert.equal(await lostAuthorityCase({ row }), 1);
}
assert.equal(await lostAuthorityCase({ readError: true }), 1);

// A newer concurrent heartbeat can win the CAS while the original Attempt is
// still active. The exact typed stale error must remain retryable, and the next
// entry must reuse the same binding rather than acquire replacement authority.
{
	const f = fixture();
	await f.startPending();
	const error = staleHeartbeat();
	const heartbeat = f.client.heartbeatWorkAttempt;
	f.client.heartbeatWorkAttempt = async () => {
		f.attempts[0]!.heartbeatAt = "2026-09-19T22:00:01Z";
		throw error;
	};
	const deps = { ...f.deps, requireActiveAttempt: true };
	const renewal = f.rows.get(RENEWAL_KEY);
	await assert.rejects(
		withDelegatedWorkLease(input, deps, async () =>
			assert.fail("CAS loser cannot execute"),
		),
		(actual) => actual === error,
	);
	assert.equal(f.rows.get(RENEWAL_KEY), renewal);
	f.client.heartbeatWorkAttempt = heartbeat;
	assert.equal(
		await withDelegatedWorkLease(input, deps, async () => "recovered"),
		"recovered",
	);
	assert.equal(f.lists, 2, "only initial binding and the conflict read");
}

// A refusal that persists across renewal ticks stops after the retry limit,
// so the tick makes at most three CONFLICT calls before it fences the run.
{
	const f = fixture();
	await f.startPending();
	let refusals = 0;
	f.client.heartbeatWorkAttempt = async () => {
		refusals++;
		throw staleHeartbeat();
	};
	assert.deepEqual(
		[await f.tick(), await f.tick(), await f.tick()],
		[true, true, false],
	);
	assert.equal(await f.renew(), false, "a stray tick after fencing is inert");
	assert.equal(refusals, 3);
	assert.match(
		String(f.rows.get("wfcancel:run-1")),
		/stale_heartbeat_retries_exhausted/,
	);
}

// A fresh paginated read finds only the bound row, even behind a newer Attempt.
{
	const f = fixture();
	f.rows.set("worklease:run-1", {
		workItemId: "work-1",
		attemptId: "attempt-1",
	});
	const cursors: unknown[] = [];
	const client: LeaseClient = {
		...f.client,
		heartbeatWorkAttempt: async () => {
			throw staleHeartbeat();
		},
		listWorkAttempts: async ({ cursor }) => {
			cursors.push(cursor);
			return {
				data: [
					{
						...f.attempts[0],
						id: cursor ? "attempt-1" : "newer-attempt",
						runtimeState: "cancelled",
						finishedAt: "2026-09-19T22:00:00Z",
					},
				],
				nextCursor: cursor
					? null
					: { at: "2026-09-19T22:01:00Z", id: "newer-attempt" },
			} as unknown as Awaited<ReturnType<LeaseClient["listWorkAttempts"]>>;
		},
	};
	await assert.rejects(
		withDelegatedWorkLease(
			input,
			{ ...f.deps, getClient: async () => client, requireActiveAttempt: true },
			async () => assert.fail("terminal Attempt cannot execute"),
		),
		/delegated_work_authority_lost:/,
	);
	assert.equal(cursors.length, 2);
}

// An unavailable entry client is not evidence that the retained Attempt ended.
{
	const f = fixture();
	const binding = { workItemId: "work-1", attemptId: "attempt-1" };
	f.rows.set("worklease:run-1", binding);
	f.clientAvailable = false;
	await assert.rejects(
		withDelegatedWorkLease(
			input,
			{ ...f.deps, requireActiveAttempt: true },
			async () => assert.fail("no client cannot authorize execution"),
		),
		/^Error: Delegated Work lease client is unavailable$/,
	);
	assert.equal(f.rows.get("worklease:run-1"), binding);
	assert.equal(f.canceled, false);
}

// Outages defer renewal without fencing the run.
{
	const f = fixture();
	await f.startPending();
	let outage: Error = staleHeartbeat({ status: 503, detail: "" });
	const heartbeat = f.client.heartbeatWorkAttempt;
	f.client.heartbeatWorkAttempt = async () => {
		throw outage;
	};
	assert.equal(await f.tick(), true, "a 503 defers renewal");
	outage = new Error("RPC workItems/heartbeatAttempt timed out after 8000ms");
	assert.equal(await f.tick(), true, "a timeout defers renewal");
	f.client.listWorkAttempts = async () => {
		throw new Error("read unavailable");
	};
	outage = staleHeartbeat();
	assert.equal(
		await f.tick(),
		true,
		"stale plus an unreadable row is inconclusive",
	);
	f.client.heartbeatWorkAttempt = heartbeat;
	assert.equal(await f.tick(), true, "the next tick renews normally");
	assert.equal(f.heartbeats, 2);
	assert.equal(f.canceled, false);

	f.client.heartbeatWorkAttempt = async () => {
		throw new Error("STALE_ATTEMPT");
	};
	assert.equal(await f.tick(), false, "an untyped refusal still fails closed");
	assert.equal(f.canceled, true);
}
