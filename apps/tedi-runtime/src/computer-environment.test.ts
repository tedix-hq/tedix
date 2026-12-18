import {
	ComputerWorkflowContinuation,
	retainComputerForNativeExecutions,
} from "./computer-workflow-continuation";
import { collectComputerExecutionWake } from "./computer-execution-wake";
import assert from "node:assert/strict";
import { reconcileWorkstation } from "./workstation";
import {
	ComputerEnvironmentController,
	type ComputerEnvironmentActions,
} from "./computer-environment";
import {
	computerEffectKey,
	type ExecRoundTrip,
} from "./computer-environment-receipts";
import {
	reconcileComputerEffect,
	computerRepositoryReader,
	computerScratchState,
} from "./computer-repository-readers";
import {
	createComputerEnvironmentTools,
	computerEnvironmentWorkspace,
} from "./computer-environment-tools";
import { asSchema, tool } from "ai";
import { z } from "zod";
type Receipt = Record<string, unknown>;
type ControllerArgs = ConstructorParameters<
	typeof ComputerEnvironmentController
>;
const values = new Map<string, unknown>();
const store = {
	delete: async (key: string) => values.delete(key),
	get: async <T>(key: string) => values.get(key) as T | undefined,
	put: async <T>(key: string, value: T) => {
		values.set(key, value);
	},
};
const files = new Map<string, string>();
let opens = 0;
const deterministicDeadline = (budgetMs: number) => ({
	budgetMs,
	now: () => 0,
});
const actions = {
	close: async (environment: { leaseId: string }) => ({
		ok: true,
		leaseId: environment.leaseId,
		leaseStatus: "released",
	}),
	open: async () => ({ ok: true, leaseId: `lease-${++opens}` }),
	status: async () => ({
		ok: true,
		readiness: { toolsReady: true, repoReady: true },
		repoSync: { workdir: "/home/tedi/workstation/repo" },
	}),
	files: async (
		environment: { leaseId: string },
		operation: string,
		input: Record<string, unknown>,
	) => {
		const path = `${environment.leaseId}:${input.path}`;
		if (operation === "reversible_write") {
			const previousContent = files.get(path) ?? null;
			files.set(path, String(input.content));
			return { ok: true, previousContent };
		}
		if (operation === "guarded_restore") {
			if ((files.get(path) ?? null) !== input.expectedContent)
				return { ok: false, error: "workspace_rollback_conflict" };
			if (input.previousContent === null) files.delete(path);
			else files.set(path, String(input.previousContent));
		}

		if (operation === "write") files.set(path, String(input.content));
		if (operation === "delete") files.delete(path);
		return { ok: true, operation, content: files.get(path) ?? null };
	},
	start: async () => ({ ok: true }),
	read: async () => ({ ok: true, terminal: true, exitCode: 0 }),
	wait: async () => ({ ok: true, terminal: true, exitCode: 0 }),
	cancel: async () => ({ ok: true, terminal: true, canceled: true }),
};
const computer = (
	scope: string,
	overrides: Partial<ComputerEnvironmentActions> = {},
	options: {
		store?: ControllerArgs[0];
		pause?: ControllerArgs[3];
		owner?: string;
		watch?: ControllerArgs[5];
		acquisition?: ControllerArgs[6];
	} = {},
) =>
	new ComputerEnvironmentController(
		options.store ?? store,
		scope,
		{ ...actions, ...overrides },
		options.pause,
		options.owner,
		options.watch,
		options.acquisition,
	);
const rec = async (value: Promise<unknown>) => (await value) as Receipt;
const counted = () => {
	const action = async () => {
		action.calls++;
		return { ok: true };
	};
	action.calls = 0;
	return action;
};
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const confirmedLease = (callId: string) =>
	(
		values.get(`computer-acquisition:${callId}`) as {
			confirmed?: { leaseId: string };
		}
	).confirmed?.leaseId;
const expectReceipt = (actual: object, expected: Receipt) => {
	for (const [key, value] of Object.entries(expected))
		assert.deepEqual((actual as Receipt)[key], value, key);
};
const toolCall = (toolCallId: string) => ({
	toolCallId,
	messages: [],
	context: undefined,
});

// An unavailable observation keeps the execution handle and its wake.
{
	const start = counted();
	const watched: string[] = [];
	const observed = { ok: false, terminal: false, observation: "unavailable" };
	const controller = computer(
		"scope-unavailable-observation",
		{
			open: async () => ({ ok: true, leaseId: "unavailable-lease" }),
			start,
			wait: async () => ({
				...observed,
				error: "provider detail",
				hint: "rerun",
				running: false,
			}),
			read: async () => observed,
		},
		{
			pause: async () => {
				throw new Error("An unknown observation must not busy-wait");
			},
			watch: {
				detached: async ({ executionId }) => watched.push(executionId),
				collected: async () => assert.fail("nothing terminal was read"),
			},
		},
	);
	await controller.open();
	const call = () =>
		rec(controller.exec({ command: "bun run build" }, "unavailable-call"));
	const initial = await call();
	assert.equal(initial.running, true, "internal continuation stays armed");
	assert.equal(initial.observation, "unavailable");
	assert.equal(initial.error, undefined, "provider errors are not controls");
	assert.equal((await call()).executionId, initial.executionId);
	assert.deepEqual(watched, [initial.executionId]);
	assert.equal(start.calls, 1);
}
const first = computer("scope-a");
const restarted = computer("scope-a");
await Promise.all([first.open("repository"), restarted.open("repository")]);
assert.equal(
	(await rec(first.open("shell"))).ok,
	false,
	"a healthy checkout cannot switch to shell",
);
assert.equal((await first.selected())?.preparation, "repository");
assert.equal(opens, 1, "concurrent opens reuse one lease");
// A receipt can expose only the current repository's observed start SHA.
{
	const startSha = "a".repeat(40);
	let start: unknown = startSha;
	const status = async () => ({
		...(await actions.status()),
		repoSync: { workdir: "/prepared/repo", treePreflight: { startSha: start } },
	});
	const controller = computer("prepared-start", {
		status,
		start: async () => assert.fail("opening must not probe Git"),
	});
	assert.equal(
		(await rec(controller.open("repository"))).preparedStartSha,
		startSha,
	);
	for (const value of [undefined, "not-a-commit"]) {
		start = value;
		assert.equal("preparedStartSha" in (await rec(controller.open())), false);
	}
	start = startSha;
	const shell = await rec(
		computer("prepared-start-shell", { status }).open("shell"),
	);
	assert.equal("preparedStartSha" in shell, false);
}
await first.file("write", { path: "test.js", content: "exact tested bytes" });
{
	const browserUrl = "https://api.example.com/computer-preview/open/example";
	const command = "python3 -m http.server 8080";
	const home = "/home/tedi/workstation";
	const controller = computer("live-preview", {
		devServer: async ({ cwd }, request) => {
			expectReceipt({ ...request, cwd }, { command, port: 8080, cwd: home });
			return { ok: true, preview: { browserUrl } };
		},
	});
	const start = () => rec(controller.devServer(command, 8080, "preview"));
	assert.equal((await start()).ok, false);
	await controller.open("shell");
	assert.equal((await start()).browserUrl, browserUrl);
}
assert.equal(
	(await rec(restarted.file("read", { path: "test.js" }))).content,
	"exact tested bytes",
);
const second = computer("scope-b");
await second.open("shell");
assert.equal(
	(await rec(second.file("read", { path: "test.js" }))).content,
	null,
	"distinct tasks do not share files",
);
const execution = await rec(first.exec({ command: "node --test" }));

// A foreground command waits in the workstation and returns its output without
// a Durable Object read or a completion wake.
{
	let waits = 0;
	const controller = computer(
		"scope-inline",
		{
			read: async () => assert.fail("foreground exec must not poll"),
			wait: async () => {
				waits++;
				return {
					ok: true,
					terminal: true,
					stdoutTail: "waited",
					waitedMs: 4200,
				};
			},
		},
		{
			watch: {
				detached: async () => assert.fail("inline result holds completion"),
				collected: async () => {},
			},
		},
	);
	await controller.open();
	const result = await rec(controller.exec({ command: "bun run test" }));
	assert.equal(waits, 1);
	assert.equal(result.stdout, "waited");
	assert.equal((result.roundTrip as ExecRoundTrip).containerWaitedMs, 4200);
}

// A detached command arms a wake before returning. A running read waits once,
// and terminal collection cancels the promised notification.
{
	const armed: string[] = [];
	const collected: string[] = [];
	let processId = "";
	let reads = 0;
	let pauses = 0;
	const controller = computer(
		"scope-watch",
		{
			start: async (_environment, input) => {
				processId = input.processId;
				return { ok: true };
			},
			wait: async () => ({ ok: true, terminal: false }),
			read: async (_environment, id) => {
				assert.equal(id, processId);
				reads++;
				return pauses === 0
					? { ok: true, running: true, terminal: false }
					: { ok: true, terminal: true, exitCode: 2, stdoutTail: "failed" };
			},
		},
		{
			pause: async () => {
				pauses++;
			},
			watch: {
				detached: async ({ executionId }) => armed.push(executionId),
				collected: async (id) => collected.push(id),
			},
		},
	);
	await controller.open();
	const detached = await rec(controller.exec({ command: "bun run build" }));
	expectReceipt(detached, { status: "running", executionId: processId });
	assert.deepEqual(armed, [processId]);
	assert.deepEqual(collected, []);
	assert.equal(reads, 0);
	const finished = await rec(controller.execution(processId, false));
	expectReceipt(finished, { exitCode: 2, stdout: "failed", status: undefined });
	assert.equal(reads, 2);
	assert.equal(pauses, 1);
	assert.deepEqual(collected, [processId]);
	await controller.execution(processId, false);
	assert.equal(reads, 3, "terminal reads do not wait and refresh");
	assert.equal(pauses, 1);
}

// A transport deadline preserves the dispatched handle. It provides no
// container timing and cannot confirm a cancellation.
{
	const timeout = { ok: false, requestTimedOut: true, waitedMs: 120_000 };
	let dispatchedId = "";
	const controller = computer(
		"scope-transport-timeout",
		{
			start: async (_environment, input) => {
				dispatchedId = input.processId;
				return timeout;
			},
			wait: async () => assert.fail("start timeout should detach"),
			read: async () => timeout,
			cancel: async () => timeout,
		},
		{ pause: async () => assert.fail("a transport timeout returns at once") },
	);
	await controller.open();
	const started = controller.exec({ command: "bunx tsc --noEmit" });
	for (const receipt of [
		await rec(started),
		await rec(controller.execution(dispatchedId, false)),
	]) {
		expectReceipt(receipt, { status: "running", executionId: dispatchedId });
		assert.equal(
			(receipt.roundTrip as ExecRoundTrip).containerWaitedMs,
			undefined,
		);
		assert.equal(receipt.waitedMs, undefined);
	}
	const cancel = await rec(controller.execution(dispatchedId, true));
	expectReceipt(cancel, {
		ok: false,
		status: undefined,
		requestTimedOut: true,
	});
}
assert.equal(
	(await rec(second.execution(String(execution.executionId), false))).ok,
	false,
	"execution ownership is scope-bound",
);
const native = {
	read: tool({
		inputSchema: z.object({ path: z.string() }),
		execute: async () => ({ content: "scratch" }),
	}),
	exec: tool({
		inputSchema: z.object({ command: z.string() }),
		execute: async () => ({ stdout: "scratch" }),
	}),
};
const tools = createComputerEnvironmentTools(native, first);
assert.equal(
	(
		(await tools.read!.execute!(
			{ path: "test.js" } as never,
			toolCall("read"),
		)) as { content: string }
	).content,
	"exact tested bytes",
	"file tools use the selected native disk",
);

const scratch = {
	readFile: async () => "scratch",
	writeFile: async () => {},
	deleteFile: async () => true,
	diffContent: async () => "",
};
const workspace = computerEnvironmentWorkspace(scratch, first);
await workspace.writeFile("new.js", "new\n");
assert.equal(await workspace.readFile("new.js"), "new\n");
const readRepositoryFile = computerRepositoryReader(scratch, first);
await workspace.writeFile("src/a.ts", "export {};\n");
assert.equal(await readRepositoryFile("repo/src/a.ts"), "export {};\n");
assert.equal(await readRepositoryFile("repo/./src//a.ts"), "export {};\n");
for (const path of [
	"repo/../x",
	"repo/src/../x",
	"repo//src/a.ts",
	"/src/a.ts",
])
	await assert.rejects(
		readRepositoryFile(path),
		/relative path without parent-directory segments/,
	);
await assert.rejects(
	computerScratchState(scratch, first).readFile(),
	/scratch storage/,
);
const frozen = computerEnvironmentWorkspace(
	scratch,
	first,
	(await first.selected())!,
);
await first.close();
await first.open("shell");
assert.equal(
	await frozen.readFile("new.js"),
	"new\n",
	"recovery stays on the execution's original filesystem",
);
assert.equal(await workspace.readFile("new.js"), null);
assert.equal(
	(await rec(first.execution(String(execution.executionId), false))).terminal,
	true,
);
// The provider tool ID survives a restart and close without replaying effects.
{
	const start = counted();
	const controller = computer("once", { start });
	await controller.open("shell");
	const input = { command: "increment-counter" };
	const [a, b] = (await Promise.all([
		controller.exec(input, "durable-call"),
		controller.exec(input, "durable-call"),
	])) as Array<{ executionId: string }>;
	assert.equal(start.calls, 1);
	assert.equal(a!.executionId, b!.executionId);
	await controller.close();
	const resumed = computer("once", { start });
	await resumed.exec(input, "durable-call");
	assert.equal(start.calls, 1, "close keeps the original receipt");
	await assert.rejects(
		resumed.exec({ command: "different" }, "durable-call"),
		/identity/,
	);
	await assert.rejects(
		computer("wrong-scope", { start }).exec(input, "durable-call"),
		/identity/,
	);
	await createComputerEnvironmentTools(native, resumed).exec!.execute!(
		input as never,
		toolCall("durable-call"),
	);
	assert.equal(start.calls, 1, "tool routing preserves journal ownership");
}

async function assertUnconfirmedOpen(opening: Promise<unknown>) {
	const result = await rec(opening);
	expectReceipt(result, { ok: false, ready: false });
	assert.match(String(result.error), /readiness and ownership are unconfirmed/);
	assert.equal(result.pending, undefined);
	for (const field of ["acquired", "leaseId", "cwd", "readinessTimedOut"])
		assert.equal(field in result, false, `uncertainty must not claim ${field}`);
	assert.equal("preparedStartSha" in result, false);
	return result;
}

// Cold startup never reports a file operation or command as executed.
{
	const dispatch = counted();
	const cold = computer(
		"cold",
		{
			status: async () => ({ ok: true, readiness: { toolsReady: false } }),
			files: dispatch,
			start: dispatch,
		},
		{ acquisition: deterministicDeadline(10) },
	);
	await assertUnconfirmedOpen(cold.open("shell"));
	const write = await rec(
		cold.file("write", { path: "pending.txt", content: "never written" }),
	);
	expectReceipt(write, { executed: false, operation: "write" });
	const command = await rec(cold.exec({ command: "never-run" }, "cold-call"));
	assert.equal(command.executed, false);
	assert.equal(await cold.hasEffect("cold-call"), false);
	assert.equal(dispatch.calls, 0);
}

// Task continuation uses the same disk, but a late terminal callback cannot
// close a successor run's selection. Failed cleanup must retain its target.
{
	let closes = 0;
	let fail = true;
	const close = async (environment: { leaseId: string }) => {
		closes++;
		return fail ? { ok: false } : actions.close(environment);
	};
	const previous = computer("task-lifecycle", { close }, { owner: "run-1" });
	await previous.open("repository");
	const id = (await previous.selected())?.leaseId;
	const next = computer("task-lifecycle", { close }, { owner: "run-2" });
	await next.open();
	assert.equal((await next.selected())?.leaseId, id);
	await previous.finish("run-1");
	assert.equal(closes, 0, "late completion keeps the successor's");
	assert.equal((await rec(next.finish("run-2"))).ok, false);
	assert.equal((await next.selected())?.leaseId, id, "retry keeps target");
	fail = false;
	await next.finish("run-2");
	assert.equal(await next.selected(), undefined);
	assert.equal((await rec(next.close())).closed, false);
	assert.equal(closes, 2, "completed cleanup is idempotent");
}

// Recovery observes the exact retained process without dispatching another command.
{
	const environment = {
		leaseId: "retained-lease",
		cwd: "/repo",
		preparation: "repository",
	};
	const effects = {
		get: async <T>(key: string) =>
			(key === computerEffectKey("interrupted")
				? { environment, executionId: "retained-process" }
				: undefined) as T | undefined,
	};
	let reads = 0;
	const read = async (selected: unknown, id: string) => {
		reads++;
		assert.deepEqual(selected, environment);
		assert.equal(id, "retained-process");
		return { ok: true, found: true, running: true, terminal: false };
	};
	const reconcile = (
		id: string,
		observe: Parameters<typeof reconcileComputerEffect>[2],
	) => reconcileComputerEffect(effects, id, observe);
	assert.deepEqual(await reconcile("interrupted", read), {
		executionId: "retained-process",
		terminal: false,
		running: true,
		exitCode: null,
		canceled: false,
		timedOut: false,
	});
	assert.equal(await reconcile("missing", read), null);
	assert.equal(reads, 1);
	for (const receipt of [
		{ ok: false, found: true, running: true, terminal: false },
		{ ok: true, found: false, running: true, terminal: false },
		{ ok: true, found: true, running: false, terminal: false },
		{ ok: true, found: true, running: true },
	])
		assert.equal(await reconcile("interrupted", async () => receipt), null);
}

// Recovery retains the failed body and leaves old execution receipts pinned.
{
	let failedLease: string | undefined;
	let everyLeaseFails = false;
	let leaseStatus = "active";
	let statusOk = true;
	const close = counted();
	const bodySetupError = "the body refused to start";
	const generations: string[] = [];
	const recovery = computer("recovery", {
		open: async (_, generation) => {
			generations.push(generation);
			return { ok: true, leaseId: `recovery-${generations.length}` };
		},
		close,
		status: async (env) => {
			const failing = everyLeaseFails || env.leaseId === failedLease;
			return {
				...(await actions.status()),
				// A dead lease reports an unhealthy envelope; a replacement does not.
				ok: failing ? statusOk : true,
				bootstrap: { lastBootstrapError: "the body wrote this long ago" },
				// `setupError` is the body's own refusal to come up, and the only
				// thing that makes a fresh `blocked` lease a failure rather than a
				// container that has not finished booting.
				setupError: failing && everyLeaseFails ? bodySetupError : null,
				workstationLease: { status: failing ? leaseStatus : "active" },
			};
		},
		read: async (env) => ({
			...(await actions.read()),
			stdoutTail: env.leaseId,
		}),
	});
	await recovery.open("repository");
	const prior = (await recovery.selected())!;
	failedLease = prior.leaseId;
	const oldExecution = await rec(recovery.exec({ command: "pwd" }));
	for (const state of ["active", "unknown"]) {
		leaseStatus = state;
		await recovery.open();
		assert.equal((await recovery.selected())?.leaseId, prior.leaseId);
		assert.equal(generations.length, 1);
	}
	// An aged, blocked lease with an unhealthy envelope can be replaced.
	const stranded = {
		...prior,
		openedAt: Date.now() - 30 * 60_000,
		ready: false,
	};
	values.set("recovery", stranded);
	leaseStatus = "blocked";
	statusOk = false;
	const recovered = await rec(recovery.open());
	expectReceipt(recovered, {
		ok: true,
		retainedLeaseId: prior.leaseId,
		retainedLeaseStatus: "blocked",
	});
	assert.deepEqual(
		(values.get(`recovery:retained:${prior.leaseId}`) as Receipt).environment,
		stranded,
		"the failed body is retained exactly as it was, not reconstructed",
	);
	assert.notEqual((await recovery.selected())?.leaseId, prior.leaseId);
	assert.notEqual(generations[0], generations[1]);
	assert.equal((await recovery.selected())?.preparation, "repository");
	assert.equal(
		(await rec(recovery.execution(String(oldExecution.executionId), false)))
			.stdout,
		prior.leaseId,
	);
	assert.equal(close.calls, 0, "recovery keeps the failed environment");

	// When each replacement fails, recovery stops at the attempt ceiling.
	const beforeCeiling = generations.length;
	everyLeaseFails = true;
	values.set("recovery", {
		...(await recovery.selected()),
		openedAt: stranded.openedAt,
		ready: false,
	});
	const exhausted = await rec(recovery.open());
	expectReceipt(exhausted, {
		ok: false,
		blockedLeaseStatus: "blocked",
		bodyError: bodySetupError,
	});
	assert.equal(generations.length - beforeCeiling, 2, "bounded replacement");
}

// A terminal clone failure is actionable, not a new-container retry loop.
{
	const scope = "terminal-repo-failure";
	let leaseOpens = 0;
	const start = counted();
	let repoSync: Receipt = {
		status: "failed",
		executionState: "terminal",
		executionId: "clone-429",
		error: "GitHub clone failed: HTTP 429 Too Many Requests",
		treePreflight: { startSha: "a".repeat(40) },
	};
	const controller = computer(scope, {
		open: async () => ({ ok: true, leaseId: `terminal-${++leaseOpens}` }),
		status: async (_environment, _timeoutMs, refreshNative) => {
			const updated = repoSync.status === "updated";
			return {
				ok: true,
				status: updated ? "ready" : "blocked",
				setupError: null,
				credentials: {
					configured: true,
					status: "brokered",
					...(refreshNative
						? {
								probe: {
									status: "valid",
									httpStatus: 200,
									responseHeaders: {
										"x-github-request-id": "SAFE-REQUEST-ID",
										authorization: "must-not-forward",
									},
								},
							}
						: {}),
					secret: "must-not-forward",
				},
				workstationLease: { status: updated ? "active" : "blocked" },
				bootstrap: { installStatus: "blocked", lastBootstrapError: "old" },
				readiness: { toolsReady: true, repoReady: updated },
				repoSync,
			};
		},
		start,
	});
	const opened = await rec(controller.open("repository"));
	expectReceipt(opened, { ok: false, ready: false, leaseId: "terminal-1" });
	assert.equal("cwd" in opened, false);
	assert.equal("preparedStartSha" in opened, false);
	assert.match(String(opened.error), /HTTP 429/);
	assert.deepEqual(opened.credentials, {
		configured: true,
		status: "brokered",
	});
	const diagnosed = await rec(controller.open("repository"));
	assert.deepEqual(diagnosed.credentials, {
		configured: true,
		status: "brokered",
		probe: {
			status: "valid",
			httpStatus: 200,
			responseHeaders: { "x-github-request-id": "SAFE-REQUEST-ID" },
		},
	});
	const selected = (await controller.selected())!;
	await store.put(scope, { ...selected, openedAt: Date.now() - 7 * 60_000 });
	const rejected = await rec(controller.exec({ command: "echo must-not-run" }));
	expectReceipt(rejected, { ok: false, executed: false, pending: undefined });
	assert.equal(start.calls, 0);
	assert.equal((await controller.selected())?.leaseId, "terminal-1");
	// A current successful status can recover the same selection despite stale text.
	repoSync = { status: "updated", executionState: "terminal" };
	assert.equal((await rec(controller.open("repository"))).ready, true);
	assert.equal(leaseOpens, 1);
}

// A blocked lease with setup still in progress must be allowed to become ready.
{
	let leases = 0;
	let waitedMs = 0;
	const slowStart = computer("slow-start", {
		open: async () => ({ ok: true, leaseId: `slow-${++leases}` }),
		status: async (environment) => {
			waitedMs += 100_000;
			environment.openedAt = Date.now() - waitedMs;
			if (waitedMs < 200_000)
				return {
					ok: true,
					ready: false,
					status: "blocked",
					setupError: null,
					bootstrap: {
						lastBootstrapError:
							"GitHub credentials are required before the repo can be prepared",
					},
					readiness: { toolsReady: false, repoReady: false },
					repoSync: {
						status: "failed",
						executionState: "running",
						error: "old clone error",
					},
					workstationLease: { status: "blocked" },
				};
			return {
				...(await actions.status()),
				ready: true,
				status: "ready",
				workstationLease: { status: "active" },
			};
		},
	});
	assert.equal((await rec(slowStart.open("repository"))).ready, true);
	assert.equal(leases, 1, "a starting body is waited for on the same lease");
}

// Timeout finalization cannot wait indefinitely for fresh ownership reads.
// Identical callers share the bounded outcome and retain the original journal.
{
	const scope = "blocked-final-ownership";
	let blockOwnership = false;
	let blockedOwnershipReads = 0;
	let releaseOwnership!: () => void;
	const ownershipBlocked = new Promise<void>((resolve) => {
		releaseOwnership = resolve;
	});
	const blockedStore = {
		...store,
		get: async <T>(key: string): Promise<T | undefined> => {
			if (
				blockOwnership &&
				(key === `${scope}:owner` || key === `${scope}:generation`)
			) {
				blockedOwnershipReads++;
				await ownershipBlocked;
			}
			return store.get<T>(key);
		},
	};
	let provisions = 0;
	let releaseStatus!: (value: unknown) => void;
	const lateStatus = new Promise<unknown>((resolve) => {
		releaseStatus = resolve;
	});
	let firstStatus = true;
	const bindings = {
		open: async () => ({ ok: true, leaseId: `bounded-final-${++provisions}` }),
		status: async () => {
			if (!firstStatus) return actions.status();
			firstStatus = false;
			blockOwnership = true;
			return lateStatus;
		},
	};
	const controller = computer(scope, bindings, {
		store: blockedStore,
		owner: "bounded-owner",
		acquisition: deterministicDeadline(10),
	});
	const both = Promise.allSettled([
		controller.open("repository", `${scope}:open`),
		controller.open("repository", `${scope}:open`),
	]);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const outcomes = await Promise.race([
			both,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error("open exceeded its total deadline")),
					250,
				);
			}),
		]);
		for (const result of outcomes) {
			assert.equal(result.status, "fulfilled");
			if (result.status === "fulfilled")
				await assertUnconfirmedOpen(Promise.resolve(result.value));
		}
	} finally {
		clearTimeout(timer);
		blockOwnership = false;
		releaseOwnership();
	}
	assert.equal(blockedOwnershipReads, 0, "expired deadlines start no reads");
	assert.equal(confirmedLease(`${scope}:open`), "bounded-final-1");
	const next = computer(scope, bindings, {
		store: blockedStore,
		owner: "successor-owner",
	});
	await next.open("repository", `${scope}:successor`);
	releaseStatus({
		ok: true,
		readiness: { toolsReady: true, repoReady: true },
		repoSync: { workdir: "/stale-path" },
	});
	await tick();
	assert.equal((await next.selected())?.cwd, "/home/tedi/workstation/repo");
	await assert.rejects(
		controller.open("repository", `${scope}:open`),
		/owner or generation changed/,
	);
	assert.equal(values.get(`${scope}:owner`), "successor-owner");
	assert.equal(provisions, 1);
}

// An unready repository has no public checkout path. The next relative exec
// resolves readiness on the same lease; explicitly chosen directories still win.
{
	let provisioned = 0;
	let statusCalls = 0;
	const executionCwds: unknown[] = [];
	const controller = computer(
		"repository-cwd-after-deadline",
		{
			open: async (_preparation, _generation, _work, confirmed) => {
				provisioned++;
				const receipt = { ok: true, leaseId: "checkout-once" };
				await confirmed?.(receipt);
				return receipt;
			},
			status: async () => {
				if (++statusCalls === 1) return new Promise(() => {});
				return {
					ok: true,
					readiness: { toolsReady: true, repoReady: true },
					repoSync: { workdir: "/workspace/repos/org/repo" },
				};
			},
			start: async (_environment, input) => {
				executionCwds.push(input.cwd);
				return { ok: true };
			},
		},
		{ owner: "checkout-owner", acquisition: deterministicDeadline(15) },
	);
	await assertUnconfirmedOpen(
		controller.open("repository", "checkout-owner:open"),
	);
	assert.equal((await controller.selected())?.cwd, "/home/tedi/workstation");
	await controller.exec({ command: "git status" });
	await controller.exec({ command: "pwd", cwd: "/workspace/explicit" });
	assert.deepEqual(executionCwds, [
		"/workspace/repos/org/repo",
		"/workspace/explicit",
	]);
	const ready = await rec(controller.open("repository"));
	expectReceipt(ready, { ready: true, cwd: "/workspace/repos/org/repo" });
	assert.equal(provisioned, 1);
}

// Explicit open observes the same lease again, including a new owner and a
// cache that is still within the operation freshness window. A timed-out
// refresh must not leave stale readiness available to a following command.
{
	const scope = "reopen-freshness";
	let provisions = 0;
	const start = counted();
	let state: "ready" | "syncing" | "hung" = "ready";
	const bindings: Partial<ComputerEnvironmentActions> = {
		open: async () => ({ ok: true, leaseId: `freshness-${++provisions}` }),
		status: async () => {
			if (state === "hung") return new Promise(() => {});
			return {
				ok: true,
				readiness: { toolsReady: true, repoReady: state === "ready" },
				repoSync: { workdir: "/workspace/repos/current", status: state },
			};
		},
		start,
	};
	const initial = computer(scope, bindings, { owner: "old-owner" });
	await initial.open("repository", `${scope}:initial`);
	const selected = (await initial.selected())!;
	const generation = values.get(`${scope}:generation`);
	values.set(scope, { ...selected, checkedAt: Date.now() });
	state = "syncing";
	const current = computer(scope, bindings, {
		owner: "new-owner",
		acquisition: deterministicDeadline(10),
	});
	await assertUnconfirmedOpen(current.open("repository", `${scope}:refresh`));
	assert.equal((await current.selected())?.ready, false);
	assert.equal((await current.selected())?.leaseId, selected.leaseId);
	assert.equal(values.get(`${scope}:generation`), generation);
	assert.equal(values.get(`${scope}:owner`), "new-owner");
	const blocked = await rec(current.exec({ command: "must-not-run" }));
	assert.equal(blocked.executed, false);
	assert.equal(start.calls, 0);
	state = "ready";
	const ready = await rec(current.open("repository"));
	expectReceipt(ready, { ready: true, cwd: "/workspace/repos/current" });
	// Same-owner explicit opens also refresh; a hung backend cannot preserve
	// the just-observed ready bit through the foreground deadline. The existing
	// selection is still confirmed for the new exact call before status.
	state = "hung";
	await assertUnconfirmedOpen(current.open("repository", `${scope}:hung`));
	assert.equal((await current.selected())?.ready, false);
	assert.equal(confirmedLease(`${scope}:hung`), selected.leaseId);
	state = "ready";
	await current.exec({ command: "now-ready" });
	assert.equal(start.calls, 1);
	assert.equal(provisions, 1);
}

// File and exec share readiness recovery, and neither may run after revocation.
for (const operation of ["file", "exec"] as const) {
	for (const recovery of ["late", "cold", "late_revoked"] as const) {
		const scope = `fictional-readiness-${operation}-${recovery}`;
		const succeeds = recovery === "late";
		let warming = false;
		let provisions = 0;
		let nativeReads = 0;
		let effects = 0;
		const effect = (result: Receipt) => async () => {
			assert.equal(nativeReads, 3);
			effects++;
			return result;
		};
		const controller = computer(
			scope,
			{
				open: async () => ({ ok: true, leaseId: `fictional-${++provisions}` }),
				status: async (_environment, _timeoutMs, refreshNative) => {
					if (warming && refreshNative) {
						nativeReads++;
						if (nativeReads < 3 || recovery === "cold")
							return new Promise(() => {});
					}
					return actions.status();
				},
				files: effect({ ok: true, content: "fictional source" }),
				start: effect({ ok: true }),
			},
			{
				owner: "fictional-owner",
				acquisition: {
					...deterministicDeadline(10),
					captureAuthority: async () => {
						if (warming && recovery === "late_revoked" && nativeReads === 2)
							throw new Error("Original Work authority was revoked");
						return null;
					},
				},
			},
		);
		await controller.open("repository");
		const selected = (await controller.selected())!;
		const generation = values.get(`${scope}:generation`);
		values.set(scope, { ...selected, checkedAt: Date.now() - 60_000 });
		warming = true;
		const result =
			operation === "file"
				? controller.file("read", { path: "source.md" })
				: controller.exec({ command: "fictional-read-only-command" });
		if (recovery === "late_revoked") {
			await assert.rejects(result, /Work authority was revoked/);
			assert.equal(nativeReads, 2);
		} else {
			const receipt = await rec(result);
			assert.equal(receipt.ok, succeeds);
			if (recovery === "cold") assert.equal(receipt.executed, false);
			assert.equal(nativeReads, 3);
		}
		assert.equal(effects, succeeds ? 1 : 0);
		assert.equal(provisions, 1);
		assert.equal((await controller.selected())?.leaseId, selected.leaseId);
		assert.equal(values.get(`${scope}:generation`), generation);
	}
}

// D1 can retain ready after the native container lost its checkout. Reopening
// must use the existing wake adapter, including retries after a pending/error
// receipt; a passive status read alone would incorrectly enable file/exec calls.
{
	let provisions = 0;
	let nativeReady = false;
	let pending = false;
	const start = counted();
	const wakes: Receipt[] = [];
	const env = {
		TEDI_SERVICE: {
			fetch: async (request: Request) => {
				assert.match(request.url, /\/api\/admin\/workstation\/wake$/);
				wakes.push((await request.json()) as Receipt);
				return Response.json({
					ok: nativeReady || pending,
					ready: nativeReady,
					...(nativeReady ? {} : { error: "Native checkout is not ready" }),
					readiness: { toolsReady: true, repoReady: nativeReady },
					repoSync: {
						workdir: "/home/tedi/workstation/repos/current",
						status: nativeReady ? "cloned" : "syncing",
					},
				});
			},
		} as unknown as Fetcher,
	};
	const controller = computer(
		"native-reopen",
		{
			open: async () => ({ ok: true, leaseId: `native-lease-${++provisions}` }),
			status: async (selected, _timeoutMs, refreshNative) => {
				// Historical D1 readiness remains true for passive reads.
				if (!refreshNative) return actions.status();
				return reconcileWorkstation(
					env,
					{ tediId: "t", slug: "cto" },
					selected,
				);
			},
			start,
		},
		{
			pause: async () => {
				if (pending) nativeReady = true;
			},
		},
	);
	assert.equal((await rec(controller.open("repository"))).ready, true);
	const selected = (await controller.selected())!;
	assert.equal((await rec(controller.open("repository"))).ready, false);
	assert.equal((await controller.selected())!.ready, false);
	await controller.exec({ command: "must-not-run" });
	assert.equal(start.calls, 0);
	assert.equal(wakes.length, 2);
	pending = true;
	const ready = await rec(controller.open("repository"));
	expectReceipt(ready, {
		ready: true,
		cwd: "/home/tedi/workstation/repos/current",
	});
	assert.equal(wakes.length, 4, "syncing retries actively on the same lease");
	assert.equal(provisions, 1);
	assert.ok(wakes.every((wake) => wake.leaseId === selected.leaseId));
}

// An expired lease can be replaced even when it reports an old clone failure.
{
	let provisions = 0;
	const controller = computer("expired-checkout", {
		open: async () => ({ ok: true, leaseId: `expired-${++provisions}` }),
		status: async () =>
			provisions === 1
				? {
						ok: false,
						workstationLease: { status: "expired" },
						repoSync: { status: "failed", executionState: "terminal" },
					}
				: actions.status(),
	});
	assert.equal((await rec(controller.open("repository"))).ready, true);
	assert.equal(provisions, 2);
}

// An inactive lease must be classified passively before /wake can refuse it.
{
	let provisions = 0;
	let expired = false;
	const refreshed: string[] = [];
	const controller = computer("inactive-refresh", {
		open: async () => ({ ok: true, leaseId: `inactive-${++provisions}` }),
		status: async (environment, _timeout, refreshNative) => {
			if (environment.leaseId === "inactive-1" && expired) {
				assert.equal(refreshNative, false, "inactive participant cannot wake");
				return { ok: false, workstationLease: { status: "expired" } };
			}
			if (refreshNative) refreshed.push(environment.leaseId);
			return actions.status();
		},
	});
	await controller.open("repository");
	expired = true;
	assert.equal((await rec(controller.open("repository"))).ready, true);
	assert.equal(provisions, 2);
	assert.ok(!refreshed.includes("inactive-1"));
}

// A fresh revalidation of an aged ready lease gets one persisted grace window.
// Deadline/reopen must retain it, never immediately replace the warming body or
// extend the grace on every stale-ready database receipt. The deadline carries
// the last native observation without its private text or a readiness claim.
{
	const scope = "revalidation-grace";
	let provisions = 0;
	let nativeReady = false;
	let passiveReady = true;
	let hangReads = 0;
	const controller = computer(
		scope,
		{
			open: async () => ({ ok: true, leaseId: `grace-${++provisions}` }),
			status: async (environment, _timeout, refreshNative) => {
				if (refreshNative && hangReads && ++hangReads > 2)
					return new Promise(() => {});
				const ready = refreshNative ? nativeReady : passiveReady;
				if (refreshNative) passiveReady = nativeReady;
				const repoSync = {
					status: ready ? "cloned" : "syncing",
					executionState: "admitting",
				};
				return {
					ok: true,
					ready,
					status: ready ? "ready" : "blocked",
					workstationLease: { status: ready ? "active" : "blocked" },
					readiness: { toolsReady: true, repoReady: ready },
					repoSync,
					lastObservation: refreshNative && {
						leaseId: environment.leaseId,
						refreshId: environment.revalidationId,
						source: "native_refresh",
						observedAt: "2026-09-21T20:23:40.000Z",
						repoSync: {
							...repoSync,
							executionId: "grace-clone",
							error: "PRIVATE",
						},
						provisioningFiber: { fiberId: "grace-fiber", status: "running" },
						ready: true,
					},
				};
			},
		},
		{ acquisition: deterministicDeadline(20), pause: tick },
	);
	await controller.open("repository");
	values.set(scope, {
		...(await controller.selected()),
		openedAt: Date.now() - 3_600_000,
	});
	const pending = await assertUnconfirmedOpen(controller.open("repository"));
	const { revalidationStartedAt, revalidationId } =
		(await controller.selected())!;
	assert.equal(typeof revalidationId, "string");
	assert.equal(typeof revalidationStartedAt, "number");
	const diagnostic = pending.lastObservation as Receipt;
	expectReceipt(diagnostic, { leaseId: "grace-1", refreshId: revalidationId });
	assert.equal(diagnostic.ready, undefined);
	assert.ok(!JSON.stringify(diagnostic).includes("PRIVATE"));
	passiveReady = true; // Even a repeated stale D1-ready receipt cannot renew grace.
	await assertUnconfirmedOpen(controller.open("repository"));
	hangReads = 1; // A later hung native read reports the last observed clone.
	const hung = await assertUnconfirmedOpen(controller.open("repository"));
	const seen = hung.lastObservation as Receipt;
	expectReceipt(seen, { refreshId: revalidationId });
	assert.equal((seen.repoSync as Receipt).executionId, "grace-clone");
	hangReads = 0;
	const retried = (await controller.selected())!;
	expectReceipt(retried, { revalidationStartedAt, revalidationId });
	nativeReady = true;
	assert.equal((await rec(controller.open("repository"))).ready, true);
	assert.equal((await controller.selected())!.revalidationStartedAt, undefined);
	assert.equal((await controller.selected())!.revalidationId, undefined);
	assert.equal(provisions, 1);
}

// Retrying a failed native refresh must use a fresh fiber and retain the disk.
{
	const scope = "failed-refresh-is-not-sticky";
	const refreshes = new Map<string, boolean>();
	let provisions = 0;
	const controller = computer(scope, {
		open: async () => ({ ok: true, leaseId: `bounded-${++provisions}` }),
		status: async (environment, _timeout, refreshNative) => {
			if (!refreshNative) return actions.status();
			const refreshId = environment.revalidationId!;
			assert.equal(typeof refreshId, "string");
			// A terminal refresh fiber always returns the same result for its ID.
			if (!refreshes.has(refreshId))
				refreshes.set(refreshId, refreshes.size === 0);
			return refreshes.get(refreshId)
				? { ok: false, ready: false, error: "D1 DB is overloaded" }
				: actions.status();
		},
	});
	await controller.open("repository");
	const input = { path: "source.ts", content: "export const schedules = [];" };
	await controller.file("write", input);
	values.set(scope, {
		...(await controller.selected()),
		checkedAt: Date.now() - 60_000,
	});
	const failed = await rec(controller.file("read", { path: input.path }));
	assert.equal(failed.executed, false);
	assert.match(String(failed.error), /D1 DB is overloaded/);
	assert.equal((await controller.selected())?.ready, false);
	const read = await rec(controller.file("read", { path: input.path }));
	assert.equal(read.content, input.content);
	assert.equal(refreshes.size, 2);
	assert.equal(provisions, 1);
}

// A live receipt renews readiness when a command outlasts the cached status.
{
	const scope = "live-receipt-renews-readiness";
	let statusReads = 0;
	const controller = computer(scope, {
		open: async () => ({ ok: true, leaseId: "live-receipt-lease" }),
		status: async () => {
			statusReads++;
			return actions.status();
		},
		wait: async () => {
			// The command's own runtime consumed the 30s readiness window: the
			// selected environment is stale by the time its terminal receipt lands.
			const selected = (await store.get<Receipt>(scope))!;
			await store.put(scope, { ...selected, checkedAt: Date.now() - 40_000 });
			return actions.wait();
		},
	});
	assert.equal((await rec(controller.open("repository"))).ready, true);
	statusReads = 0;
	const exec = await rec(controller.exec({ command: "fictional-command" }));
	assert.equal(exec.terminal, true);
	const selected = (await controller.selected())!;
	assert.equal(selected.ready, true);
	assert.ok(Date.now() - (selected.checkedAt ?? 0) < 30_000, "re-stamped");
	assert.equal((await rec(controller.file("read", { path: "a.ts" }))).ok, true);
	assert.equal(statusReads, 0, "the next call does not refresh again");
}

// Acceptance must be persisted before post-provision bookkeeping can suspend.
{
	const controller = computer(
		"accept-before-bookkeeping",
		{
			open: async (_preparation, _generation, _work, confirmed) => {
				await confirmed?.({
					ok: true,
					leaseId: "accepted-before-fiber",
					workstationLease: { id: "accepted-before-fiber" },
				});
				return new Promise(() => {});
			},
		},
		{ owner: "owner-fiber", acquisition: deterministicDeadline(10) },
	);
	await assertUnconfirmedOpen(controller.open("shell", "owner-fiber:open"));
	assert.equal(confirmedLease("owner-fiber:open"), "accepted-before-fiber");
}

// An unacknowledged provision remains unknown even if it answers after expiry.
{
	const scope = "unknown-provision";
	let provide!: (value: unknown) => void;
	let provisions = 0;
	const controller = computer(
		scope,
		{
			open: async (_preparation, _generation, _work, confirmed) => {
				provisions++;
				const receipt = await new Promise((resolve) => {
					provide = resolve;
				});
				await confirmed?.(receipt);
				return receipt;
			},
		},
		{ owner: "owner-unknown", acquisition: deterministicDeadline(10) },
	);
	const opening = controller.open("shell", "owner-unknown:open");
	await tick();
	await assert.rejects(
		controller.open("repository", "owner-unknown:other"),
		/different Computer acquisition/,
	);
	await assert.rejects(opening, /outcome is unknown/);
	provide({ ok: true, leaseId: "too-late" });
	await tick();
	assert.equal(values.get(scope), undefined);
	for (const call of ["owner-unknown:open", "owner-unknown:new"])
		await assert.rejects(controller.open("shell", call), /outcome is unknown/);
	assert.equal(provisions, 1);
}

// Refusal envelopes and synthesized/malformed lease identities are not proof.
for (const [name, receipt] of Object.entries({
	missingOk: { leaseId: "synthetic" },
	failed: { ok: false, leaseId: "synthetic" },
	empty: { ok: true, leaseId: " " },
	conflict: { ok: true, leaseId: "root", workstationLease: { id: "nested" } },
})) {
	const scope = `invalid-acquisition-${name}`;
	const controller = computer(scope, { open: async () => receipt });
	try {
		await controller.open("shell", `${scope}:open`);
	} catch (error) {
		assert.match(String(error), /confirmed lease|conflicting leases/);
	}
	assert.equal(values.get(scope), undefined);
	assert.equal(confirmedLease(`${scope}:open`), undefined);
}

// A NEW explicit call can replace a dead old lease; its confirmed replay cannot.
{
	const scope = "explicit-replacement";
	let generations = 0;
	let dead = false;
	const controller = computer(
		scope,
		{
			open: async () => ({ ok: true, leaseId: `explicit-${++generations}` }),
			status: async () =>
				dead
					? { ok: false, workstationLease: { status: "expired" } }
					: actions.status(),
		},
		{ owner: "replacement-owner" },
	);
	await controller.open("shell", "replacement-owner:first");
	values.set(scope, { ...(await controller.selected()), ready: false });
	dead = true;
	const replay = await rec(controller.open("shell", "replacement-owner:first"));
	assert.equal(replay.ok, false);
	assert.equal(generations, 1);
	await controller.open("shell", "replacement-owner:second");
	assert.equal(generations, 3, "a new call may attempt replacement");
}

// A failed checkout does not poison its lease: the same lease reopens as a
// shell and exec runs there without the checkout.
{
	let leaseOpens = 0;
	const started: Array<{ leaseId: string; cwd: string }> = [];
	const controller = computer("failed-checkout-shell-fallback", {
		open: async () => ({ ok: true, leaseId: `checkout-${++leaseOpens}` }),
		status: async () => ({
			ok: true,
			workstationLease: { status: "active" },
			readiness: { toolsReady: true, repoReady: false },
			repoSync: {
				status: "failed",
				executionState: "terminal",
				error: "Could not resolve host: github.com",
			},
		}),
		start: async (environment, input) => {
			started.push({ leaseId: environment.leaseId, cwd: input.cwd });
			return { ok: true };
		},
	});
	assert.equal((await rec(controller.open("repository"))).ok, false);
	const refused = await rec(controller.exec({ command: "ls" }));
	assert.equal(refused.executed, false);
	const shell = await rec(controller.open("shell"));
	const cwd = "/home/tedi/workstation";
	expectReceipt(shell, { ok: true, ready: true, cwd });
	assert.equal(leaseOpens, 1);
	const ran = await rec(controller.exec({ command: "ls" }));
	assert.notEqual(ran.executed, false);
	assert.deepEqual(started, [{ leaseId: "checkout-1", cwd }]);
}

// Waiting behind an in-flight release belongs to the foreground deadline too.
{
	let release!: (value: unknown) => void;
	const controller = computer(
		"closing-deadline",
		{
			close: async () =>
				new Promise((resolve) => {
					release = resolve;
				}),
		},
		{ owner: "closing-owner", acquisition: deterministicDeadline(10) },
	);
	await controller.open("shell", "closing-owner:first");
	const leaseId = (await controller.selected())!.leaseId;
	const closing = controller.close();
	await tick();
	await assert.rejects(
		controller.open("shell", "closing-owner:second"),
		/did not start before/,
	);
	assert.equal(values.has("computer-acquisition:closing-owner:second"), false);
	release({ ok: true, leaseId, leaseStatus: "released" });
	await closing;
}

// A deadline exactly while the old journal proof is revoked cannot return it.
{
	const scope = "replacement-revocation-deadline";
	let pauseRevocation = false;
	let resumeRevocation!: () => void;
	const delayedStore = {
		...store,
		put: async <T>(key: string, value: T) => {
			await store.put(key, value);
			if (
				pauseRevocation &&
				key === "computer-acquisition:replace-owner:second" &&
				!(value as { confirmed?: unknown }).confirmed
			) {
				pauseRevocation = false;
				await new Promise<void>((resolve) => {
					resumeRevocation = resolve;
				});
			}
		},
	};
	let dead = false;
	let provisions = 0;
	const controller = computer(
		scope,
		{
			open: async () => ({ ok: true, leaseId: `revocation-${++provisions}` }),
			status: async () => {
				if (!dead) return actions.status();
				pauseRevocation = true;
				return { ok: false, workstationLease: { status: "expired" } };
			},
		},
		{
			store: delayedStore,
			owner: "replace-owner",
			acquisition: deterministicDeadline(15),
		},
	);
	await controller.open("shell", "replace-owner:first");
	values.set(scope, { ...(await controller.selected()), ready: false });
	dead = true;
	await assert.rejects(
		controller.open("shell", "replace-owner:second"),
		/outcome is unknown/,
	);
	assert.equal(confirmedLease("replace-owner:second"), undefined);
	resumeRevocation();
	await tick();
	assert.equal(provisions, 1, "late transition must not provision again");
}

// Authenticated non-owning readers may refresh an existing selection without
// taking the owning run's lease or inventing a Work Attempt.
{
	const scope = "non-owning-reader";
	const owning = computer(scope, {}, { owner: "owning-run" });
	await owning.open();
	values.set(scope, { ...(await owning.selected()), ready: false });
	const reader = computer(
		scope,
		{},
		{ acquisition: { captureAuthority: async () => null } },
	);
	assert.equal((await rec(reader.open())).ready, true);
	assert.equal(values.get(`${scope}:owner`), "owning-run");
}

// Wake registration can fail after a process has started. Both detach paths
// must preserve the existing execution handle instead of throwing it away.
for (const path of ["start-timeout", "wait-timeout"] as const) {
	let starts = 0;
	let dispatchedId = "";
	let registrations = 0;
	const failedWake = computer(
		`scope-wake-failure-${path}`,
		{
			start: async (_environment, input) => {
				starts++;
				dispatchedId = input.processId;
				return path === "start-timeout"
					? { ok: false, requestTimedOut: true }
					: { ok: true };
			},
			wait: async () => {
				assert.equal(path, "wait-timeout");
				return { ok: true, terminal: false };
			},
		},
		{
			watch: {
				collected: async () => {},
				detached: async () => {
					registrations++;
					throw new Error(
						"computer_continuation_failed: detached Work execution has no owning session",
					);
				},
			},
		},
	);
	await failedWake.open();
	const command = { command: "git push origin scratch" };
	const result = await rec(failedWake.exec(command, `wake-failure-${path}`));
	expectReceipt(result, {
		ok: false,
		outcome: "unknown",
		executionId: dispatchedId,
	});
	assert.match(String(result.error), /computer_continuation_failed/);
	const reread = await rec(failedWake.exec(command, `wake-failure-${path}`));
	assert.equal(reread.executionId, dispatchedId);
	assert.equal(starts, 1, "same tool call never dispatches its command twice");
	assert.equal(registrations, 1);
}

// Model-only naming changes must preserve internal effect identity and scratch inputs.
{
	let scratchCalls = 0;
	let scratchInput: unknown;
	const wrapped = createComputerEnvironmentTools(
		{
			exec: tool({
				inputSchema: z.object({ command: z.string() }),
				execute: async (input) => {
					scratchCalls++;
					scratchInput = input;
					return { stdout: "scratch" };
				},
			}),
		},
		computer("deadline-model"),
	);
	const execInputSchema = wrapped.exec!.inputSchema;
	assert.ok(execInputSchema instanceof z.ZodObject);
	assert.throws(
		() => execInputSchema.parse({ command: "x".repeat(100_000) }),
		z.ZodError,
	);
	for (const args of [
		{ cwd: "x".repeat(4097) },
		{ env: { EXAMPLE: "x".repeat(8193) } },
		{
			env: Object.fromEntries(
				Array.from({ length: 65 }, (_, index) => [`VAR_${index}`, "x"]),
			),
		},
	]) {
		assert.throws(
			() => execInputSchema.parse({ command: "pwd", ...args }),
			z.ZodError,
		);
	}
	// Facet descriptors persist this same AI SDK JSON Schema conversion.
	const schema = JSON.parse(
		JSON.stringify(asSchema(wrapped.exec!.inputSchema as never).jsonSchema),
	);
	assert.ok(schema.properties.killAfterMs);
	assert.equal(schema.properties.timeoutMs, undefined);
	assert.equal(schema.additionalProperties, false);
	const call = (args: unknown) =>
		wrapped.exec!.execute!(args as never, toolCall(crypto.randomUUID()));
	for (const args of [
		{ command: "pwd", timeoutMs: 1000 },
		{ command: "pwd", killAfterMs: 999 },
		{ command: "pwd", killAfterMs: 21_600_001 },
	])
		await assert.rejects(call(args));
	assert.equal(scratchCalls, 0);
	await call({ command: "pwd", killAfterMs: 1000 });
	assert.deepEqual(scratchInput, { command: "pwd", timeoutMs: 1000 });
	await call({ command: "pwd" });
	assert.deepEqual(scratchInput, { command: "pwd" });
	const start = counted();
	const linux = computer("deadline-linux", { start });
	await linux.open("shell");
	const base = { command: "pwd", cwd: "/workspace" };
	await linux.exec(
		{ ...base, env: { B: "2", A: "1" }, timeoutMs: 1000 },
		"retained-deadline",
	);
	await createComputerEnvironmentTools(native, linux).exec!.execute!(
		{ ...base, env: { A: "1", B: "2" }, killAfterMs: 1000 } as never,
		toolCall("retained-deadline"),
	);
	assert.equal(start.calls, 1, "new naming reuses the normalized receipt");
}

// A launch/wait transport interruption must retain cleanup protection even when
// no detached receipt ever reaches the model. Exercise the actual continuation store.
for (const failure of [
	"start",
	"wait",
	"registration",
	"rejection",
	"setup-rejection",
	"none",
] as const) {
	const rows = new Map<string, unknown>();
	const storage = {
		get: async <T>(key: string) =>
			structuredClone(rows.get(key)) as T | undefined,
		put: async <T>(key: string, value: T) => {
			rows.set(key, structuredClone(value));
		},
		delete: async (key: string) => rows.delete(key),
		list: async ({ prefix }: { prefix: string }) =>
			new Map([...rows].filter(([key]) => key.startsWith(prefix))),
	} as unknown as Pick<DurableObjectStorage, "get" | "put" | "delete" | "list">;
	const owner = { runId: `retain-${failure}`, workItemId: `work-${failure}` };
	let starts = 0;
	let notifications = 0;
	let reject = failure === "rejection" || failure === "setup-rejection";
	let detach = false;
	let retainedId = "";
	const retained = (leaseId: string) =>
		retainComputerForNativeExecutions(
			storage,
			{ ...owner, leaseId },
			{
				canceled: false,
				cancel: async () => {
					throw Error("must not cancel");
				},
			},
		);
	const setupError = "Workstation credential configuration failed";
	const controller = computer(
		`retention-${failure}`,
		{
			start: async (environment, request) => {
				starts++;
				assert.equal(request.processId, retainedId);
				assert.equal(await retained(environment.leaseId), true);
				if (failure === "start") throw Error("dispatch response interrupted");
				if (!reject) return { ok: true };
				return failure === "setup-rejection"
					? { ok: false, setupError, error: setupError }
					: { ok: false, status: 400, error: "invalid command request" };
			},
			wait: async () => {
				if (failure === "wait") throw Error("wait response interrupted");
				if (detach) return { ok: true, terminal: false, running: true };
				return {
					ok: true,
					terminal: true,
					exitCode: 0,
					stdoutTail: "retained result",
				};
			},
		},
		{
			store: storage,
			owner: owner.runId,
			watch: {
				retained: async (execution) => {
					retainedId = execution.executionId;
					if (failure === "registration") throw Error("retention unavailable");
					await new ComputerWorkflowContinuation(storage).register({
						...execution,
						workItemId: owner.workItemId,
						launchedByRunId: owner.runId,
						sessionKey: "retention-session",
						homeRunId: "retention-home",
						detachedAt: Date.now(),
						attempt: 0,
					});
				},
				detached: async () => {
					notifications++;
				},
				collected: (id) => collectComputerExecutionWake(storage, id, owner),
			},
		},
	);
	await controller.open("repository");
	const result = await rec(
		failure === "setup-rejection"
			? controller.codeSearch({ pattern: "merge-conflict-recovery" })
			: controller.exec({ command: "bounded command" }, `call-${failure}`),
	);
	assert.equal(result.executionId, retainedId);
	assert.equal(starts, failure === "registration" ? 0 : 1);
	assert.equal(notifications, 0, "retention never notifies early");
	const leaseId = (await controller.selected())!.leaseId;
	assert.equal(
		await retained(leaseId),
		failure === "start" || failure === "wait",
	);
	if (failure === "rejection" || failure === "setup-rejection") {
		if (failure === "rejection") assert.equal(result.status, 400);
		else assert.equal(result.setupError, setupError);
		reject = false;
		detach = true;
		const valid = await rec(
			controller.exec({ command: "valid detached" }, "valid-after-rejection"),
		);
		assert.equal(valid.running, true);
		assert.equal(await retained(leaseId), true);
		const pending = [...rows.entries()]
			.filter(([key]) => key.startsWith("computer-exec-wake:"))
			.map(([, value]) => value as Receipt)
			.filter((value) => !value.collectedByRunId);
		assert.deepEqual(
			pending.map((value) => value.executionId),
			[valid.executionId],
			"only the valid detached command remains pending",
		);
	}
	if (failure === "start" || failure === "wait") {
		assert.equal(result.outcome, "unknown");
		const recovered = await rec(
			controller.exec({ command: "bounded command" }, `call-${failure}`),
		);
		expectReceipt(recovered, { executionId: retainedId, terminal: true });
		assert.equal(starts, 1, "recovery observes the command without redispatch");
		assert.equal(await retained(leaseId), false, "collected; cleanup may run");
	}
}

{
	const undo = computerEnvironmentWorkspace(scratch, first);
	await undo.writeFile("guarded.txt", "before");
	const receipt = await undo.writeReversibleFile!("guarded.txt", "approved");
	assert.equal(receipt.previousContent, "before");
	await undo.writeFile("guarded.txt", "newer");
	await assert.rejects(
		undo.restoreFile!("guarded.txt", "approved", receipt.previousContent),
		/workspace_rollback_conflict/,
	);
	assert.equal(await undo.readFile("guarded.txt"), "newer");
}
