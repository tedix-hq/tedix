import { ComputerWorkflowContinuation } from "./computer-workflow-continuation";
import { retainComputerForNativeExecutions } from "./computer-workflow-lease-retention";
import { collectComputerExecutionWake } from "./computer-execution-wake";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { reconcileWorkstation } from "./workstation";
import { runtimeWorkstationLease } from "./runtime-workstation-lease";
import { workstationProvisioningBaseKey } from "./workstation-provisioning-attempt";
import type { RuntimeWorkstationLeaseHost } from "./runtime-workstation-host";
import { ComputerEnvironmentController } from "./computer-environment";
import type { ComputerEnvironmentActions } from "./computer-environment-types";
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
		if (operation === "write") files.set(path, String(input.content));
		return { ok: true, content: files.get(path) ?? null };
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
assert.equal(opens, 1, "concurrent opens reuse one lease");
// A receipt can expose only the current repository's observed start SHA.
{
	const startSha = "a".repeat(40);
	let start: unknown = startSha;
	const status = async () => ({
		...(await actions.status()),
		repoSync: { workdir: "/prepared/repo", treePreflight: { startSha: start } },
		bootstrap: {
			depsReady: start === startSha,
			installProcessId: "bootstrap-install",
			nextAction: start === startSha ? null : "wait_for_install_process",
		},
	});
	const controller = computer("prepared-start", {
		status,
		start: async () => assert.fail("opening must not probe Git"),
	});
	const opened = await rec(controller.open("repository"));
	assert.equal(opened.preparedStartSha, startSha);
	assert.equal((opened.bootstrap as Record<string, unknown>).depsReady, true);
	for (const value of [undefined, "not-a-commit"]) {
		start = value;
		const reopened = await rec(controller.open());
		assert.equal("preparedStartSha" in reopened, false);
		const bootstrap = reopened.bootstrap as Record<string, unknown>;
		assert.equal(bootstrap.depsReady, false);
		assert.equal(bootstrap.installProcessId, "bootstrap-install");
		assert.equal(bootstrap.nextAction, "wait_for_install_process");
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
const second = computer("scope-b");
await second.open("shell");
assert.equal(
	(await rec(second.file("read", { path: "test.js" }))).content,
	null,
	"distinct tasks do not share files",
);

// A foreground command returns inline without polling or waking. Its live
// receipt renews readiness even if the cached status expired during the wait.
{
	const scope = "scope-inline";
	let statusReads = 0;
	const controller = computer(
		scope,
		{
			status: async () => {
				statusReads++;
				return actions.status();
			},
			read: async () => assert.fail("foreground exec must not poll"),
			wait: async () => {
				values.set(scope, {
					...(await store.get<Receipt>(scope)),
					checkedAt: Date.now() - 400_000,
				});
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
	statusReads = 0;
	const result = await rec(controller.exec({ command: "bun run test" }));
	expectReceipt(result, { terminal: true, stdout: "waited" });
	assert.equal((result.roundTrip as ExecRoundTrip).containerWaitedMs, 4200);
	assert.equal((await rec(controller.file("read", { path: "a.ts" }))).ok, true);
	assert.equal(
		statusReads,
		0,
		"the next call uses the live readiness evidence",
	);
}

// A command that ended with its start reply needs no second request. A start
// refused because the checkout is gone must refresh before the next command.
{
	let started: Receipt = {
		ok: true,
		completed: { ok: true, terminal: true, exitCode: 0, stdoutTail: "/work" },
	};
	let refreshes = 0;
	const collected: string[] = [];
	const controller = computer(
		"scope-inline-result",
		{
			start: async () => started,
			wait: async () => assert.fail("the start reply holds the result"),
			status: async (_environment, _timeoutMs, refreshNative) => {
				if (refreshNative) refreshes++;
				return actions.status();
			},
		},
		{
			watch: {
				detached: async () => assert.fail("inline result holds completion"),
				collected: async (id) => collected.push(id),
			},
		},
	);
	await controller.open();
	refreshes = 0;
	const result = await rec(controller.exec({ command: "pwd" }));
	expectReceipt(result, { terminal: true, exitCode: 0, stdout: "/work" });
	assert.deepEqual(collected, [result.executionId]);
	const completed = started;
	started = {
		ok: false,
		status: 409,
		body: { error: "repo_not_ready: native checkout disappeared" },
	};
	assert.equal((await rec(controller.exec({ command: "pwd" }))).ok, false);
	assert.equal(refreshes, 0);
	started = completed;
	assert.equal((await rec(controller.exec({ command: "pwd" }))).ok, true);
	assert.equal(refreshes, 1);
}

// A detached command arms a wake before returning. A running read waits once,
// and terminal collection cancels the promised notification.
{
	const armed: string[] = [];
	const collected: string[] = [];
	let processId = "";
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
	const finished = await rec(controller.execution(processId, false));
	expectReceipt(finished, { exitCode: 2, stdout: "failed", status: undefined });
	assert.deepEqual(collected, [processId]);
	await controller.execution(processId, false);
	assert.equal(pauses, 1, "only the running read waits before refreshing");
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
const tools = createComputerEnvironmentTools(native, restarted);
assert.equal(
	(
		(await tools.read!.execute!(
			{ path: "test.js" } as never,
			toolCall("read"),
		)) as { content: string }
	).content,
	"exact tested bytes",
	"file tools read the same native disk after a controller restart",
);

const scratch = {
	readFile: async () => "scratch",
	writeFile: async () => {},
	deleteFile: async () => true,
	diffContent: async () => "",
};
const workspace = computerEnvironmentWorkspace(scratch, first);
const readRepositoryFile = computerRepositoryReader(scratch, first);
await workspace.writeFile("src/a.ts", "export {};\n");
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
	await frozen.readFile("src/a.ts"),
	"export {};\n",
	"recovery stays on the execution's original filesystem",
);
assert.equal(await workspace.readFile("src/a.ts"), null);
// Concurrent callers and a restart after close share one effect. The model's
// deadline spelling and reordered environment variables still identify it.
{
	const dispatched: string[] = [];
	const bindings: Partial<ComputerEnvironmentActions> = {
		start: async (_environment, { command }) => {
			dispatched.push(command);
			return { ok: true };
		},
	};
	const controller = computer("once", bindings);
	await controller.open("shell");
	const input = { command: `printf '%s:%s' "$A" "$B"`, cwd: "/workspace" };
	const literal = `quoted '" $HOME`;
	const internal = { ...input, env: { B: literal, A: "1" }, timeoutMs: 1000 };
	const [a, b] = await Promise.all([
		rec(controller.exec(internal, "durable-call")),
		rec(controller.exec(internal, "durable-call")),
	]);
	assert.equal(a.executionId, b.executionId);
	assert.equal(
		(await rec(second.execution(String(a.executionId), false))).ok,
		false,
		"execution ownership is scope-bound",
	);
	await controller.close();
	const resumed = computer("once", bindings);
	const replay = await rec(
		createComputerEnvironmentTools(native, resumed).exec!.execute!(
			{ ...input, env: { A: "1", B: literal }, killAfterMs: 1000 } as never,
			toolCall("durable-call"),
		),
	);
	expectReceipt(replay, { executionId: a.executionId, terminal: true });
	await assert.rejects(
		resumed.exec({ command: "different" }, "durable-call"),
		/identity/,
	);
	await assert.rejects(second.exec(internal, "durable-call"), /identity/);
	assert.equal(
		dispatched.length,
		1,
		"tool routing reuses the normalized receipt",
	);
	assert.equal(
		execFileSync("sh", ["-c", dispatched[0]!], { encoding: "utf8" }),
		`1:${literal}`,
	);
}

// A cold open must observe the original lease past the old 20-second cutoff.
{
	let time = 0;
	let provisions = 0;
	const controller = computer(
		"single-cold-open",
		{
			open: async () => ({ ok: true, leaseId: `cold-${++provisions}` }),
			status: async () =>
				time >= 240_000
					? actions.status()
					: { ok: true, readiness: { toolsReady: false } },
		},
		{
			pause: async (ms) => {
				time += ms;
			},
			acquisition: { now: () => time },
		},
	);
	expectReceipt(await rec(controller.open("shell", "single-cold-open-call")), {
		ok: true,
		ready: true,
	});
	assert.equal(provisions, 1);
}

async function assertUnconfirmedOpen(opening: Promise<unknown>) {
	const result = await rec(opening);
	expectReceipt(result, { ok: false, ready: false });
	assert.match(String(result.error), /readiness and ownership are unconfirmed/);
	for (const field of [
		"acquired",
		"leaseId",
		"cwd",
		"readinessTimedOut",
		"preparedStartSha",
	])
		assert.equal(field in result, false, `uncertainty must not claim ${field}`);
	assert.equal(result.pending, undefined);
	return result;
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

// Recovery needs both a stored execution and a trustworthy observation.
{
	const environment = {
		leaseId: "retained-lease",
		cwd: "/repo",
		preparation: "repository",
	};
	await store.put(computerEffectKey("interrupted"), {
		environment,
		executionId: "retained-process",
	});
	const running = await reconcileComputerEffect(
		store,
		"interrupted",
		async (selected, id) => {
			assert.deepEqual(selected, environment);
			assert.equal(id, "retained-process");
			return { ok: true, found: true, running: true, terminal: false };
		},
	);
	assert.equal(running?.running, true);
	assert.equal(
		await reconcileComputerEffect(store, "missing", async () =>
			assert.fail("no stored effect"),
		),
		null,
	);
	assert.equal(
		await reconcileComputerEffect(store, "interrupted", async () => ({
			ok: false,
			running: true,
			terminal: false,
		})),
		null,
		"an unavailable observation is not proof of a running process",
	);
	// A command that already answered needs no status read: that read repeated
	// the evidence save and held up the turn after every command.
	const answered = computer("answered-effect", {
		start: async () => ({
			ok: true,
			completed: { ok: true, terminal: true, exitCode: 3 },
		}),
	});
	await answered.open();
	await answered.exec({ command: "exit 3" }, "answered-call");
	assert.partialDeepStrictEqual(
		await reconcileComputerEffect(store, "answered-call", async () =>
			assert.fail("the outcome is already stored"),
		),
		{ terminal: true, exitCode: 3, canceled: false, timedOut: false },
	);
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

// A terminal clone failure is actionable. It need not replace the lease,
// whether the checkout recovers or the caller falls back to a shell.
{
	const scope = "terminal-repo-failure";
	let leaseOpens = 0;
	const started: Array<{ leaseId: string; cwd: string }> = [];
	const failedClone = {
		status: "failed",
		executionState: "terminal",
		executionId: "clone-429",
		error: "GitHub clone failed: HTTP 429 Too Many Requests",
		treePreflight: { startSha: "a".repeat(40) },
	};
	let repoSync: Receipt = failedClone;
	const bindings: Partial<ComputerEnvironmentActions> = {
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
		start: async ({ leaseId }, { cwd }) => {
			started.push({ leaseId, cwd });
			return { ok: true };
		},
	};
	const controller = computer(scope, bindings);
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
	assert.deepEqual(started, []);
	// A current successful status can recover the same selection despite stale text.
	repoSync = { status: "updated", executionState: "terminal" };
	assert.equal((await rec(controller.open("repository"))).ready, true);
	assert.equal(leaseOpens, 1);
	repoSync = failedClone;
	const fallback = computer("checkout-shell-fallback", bindings);
	await fallback.open("repository");
	const cwd = "/home/tedi/workstation";
	expectReceipt(await rec(fallback.open("shell")), { ready: true, cwd });
	await fallback.exec({ command: "ls" });
	assert.deepEqual(started, [{ leaseId: "terminal-2", cwd }]);
}

// After the checkout fails, the edge keeps reporting the lease as blocked with
// repoReady false. The shell fallback must still run commands on that same
// computer, through the real native refresh, however old the lease is.
{
	const scope = "failed-checkout-shell";
	const cwd = "/home/tedi/workstation";
	let toolsReady = true;
	let provisions = 0;
	let wakes = 0;
	const fibers = new Map<string, Receipt>();
	const host = {
		...runtimeWorkstationLease,
		owner: {},
		state: { tediId: "t", slug: "cto" },
		ensureIdentity: async () => {},
		resolveWorkstationTurnBinding: async () => null,
		inspectFiberByKey: async (key: string) => fibers.get(key) ?? null,
		listFibers: async () => [],
		startFiber: async (
			name: string,
			run: (ctx: { stash(value: unknown): void }) => Promise<void>,
			options: { idempotencyKey: string },
		) => {
			const fiber: Receipt = { name, fiberId: options.idempotencyKey };
			fibers.set(options.idempotencyKey, fiber);
			await run({
				stash: (value) => {
					fiber.snapshot = structuredClone(value);
				},
			});
			fiber.status = "completed";
			return { ...fiber, accepted: true };
		},
		env: {
			TEDI_SERVICE: {
				fetch: async (request: Request) => {
					if (request.url.endsWith("/wake")) wakes++;
					return Response.json({
						ok: true,
						ready: false,
						status: "blocked",
						setupError: null,
						workstation: { status: "blocked" },
						workstationLease: {
							id: `no-checkout-${provisions}`,
							status: "blocked",
						},
						workstationPersistence: { status: "persisted" },
						bootstrap: { nextAction: "open_computer" },
						readiness: { toolsReady, repoReady: false },
						repoSync: {
							configured: true,
							status: "failed",
							executionState: "terminal",
							error: "GitHub clone failed",
						},
					});
				},
			},
		},
	} as unknown as RuntimeWorkstationLeaseHost;
	const started: Receipt[] = [];
	const controller = computer(scope, {
		open: async () => {
			const leaseId = `no-checkout-${++provisions}`;
			// The first setup already ended by the time its status is read.
			fibers.set(workstationProvisioningBaseKey(leaseId), {
				fiberId: "first-setup",
				status: "completed",
				createdAt: 1,
			});
			return { ok: true, leaseId };
		},
		status: (selected, timeoutMs, refreshNative) =>
			runtimeWorkstationLease.readWorkstationStatusTool.call(
				host,
				selected,
				null,
				timeoutMs,
				refreshNative ? selected.revalidationId : undefined,
			),
		start: async ({ leaseId }, input) => {
			started.push({ leaseId, cwd: input.cwd });
			return { ok: true };
		},
	});
	const age = async (times: Receipt) =>
		store.put(scope, { ...(await controller.selected()), ...times });
	// The second open also asks the computer to probe the failed checkout.
	for (const _attempt of [1, 2])
		assert.match(
			String((await rec(controller.open("repository"))).instruction),
			/repository: false/,
		);
	const probes = wakes;
	expectReceipt(await rec(controller.open("shell")), { ready: true, cwd });
	assert.equal(wakes, probes + 1, "the shell needs its own fresh receipt");
	await controller.exec({ command: "ls" });
	await age({ checkedAt: Date.now() - 31_000 });
	await controller.exec({ command: "ls" });
	// Past the startup grace, a blocked checkout must not replace the disk.
	await age({ checkedAt: 0, openedAt: Date.now() - 7 * 60_000 });
	await controller.exec({ command: "ls" });
	assert.deepEqual(started, Array(3).fill({ leaseId: "no-checkout-1", cwd }));
	assert.equal(provisions, 1);
	// The switch reads the computer, not a note left by an earlier failed open.
	await store.put(scope, {
		...(await controller.selected()),
		preparation: "repository",
		ready: false,
	});
	expectReceipt(await rec(controller.open("shell")), { ready: true, cwd });
	assert.equal(provisions, 1);
	// Without its tools the computer cannot run anything, checkout or not.
	toolsReady = false;
	await age({ checkedAt: 0, openedAt: Date.now() });
	const refused = await rec(controller.exec({ command: "ls" }));
	assert.equal(refused.executed, false);
	assert.equal(started.length, 3);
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
	const ownershipBlocked = Promise.withResolvers<void>();
	const blockedStore = {
		...store,
		get: async <T>(key: string): Promise<T | undefined> => {
			if (
				blockOwnership &&
				(key === `${scope}:owner` || key === `${scope}:generation`)
			) {
				blockedOwnershipReads++;
				await ownershipBlocked.promise;
			}
			return store.get<T>(key);
		},
	};
	let provisions = 0;
	const lateStatus = Promise.withResolvers<unknown>();
	let firstStatus = true;
	const bindings = {
		open: async () => ({ ok: true, leaseId: `bounded-final-${++provisions}` }),
		status: async () => {
			if (!firstStatus) return actions.status();
			firstStatus = false;
			blockOwnership = true;
			return lateStatus.promise;
		},
	};
	const controller = computer(scope, bindings, {
		store: blockedStore,
		owner: "bounded-owner",
		acquisition: deterministicDeadline(10),
	});
	const both = Promise.all([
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
		await assertUnconfirmedOpen(Promise.resolve(outcomes[0]));
		assert.deepEqual(outcomes[1], outcomes[0]);
	} finally {
		clearTimeout(timer);
		blockOwnership = false;
		ownershipBlocked.resolve();
	}
	assert.equal(blockedOwnershipReads, 0, "expired deadlines start no reads");
	assert.equal(confirmedLease(`${scope}:open`), "bounded-final-1");
	const next = computer(scope, bindings, {
		store: blockedStore,
		owner: "successor-owner",
	});
	await next.open("repository", `${scope}:successor`);
	lateStatus.resolve({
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

// An unready repository has no public checkout path and must not accept writes.
// The next relative exec can recover the checkout on the same lease.
{
	let provisioned = 0;
	let checkoutReady = false;
	const repo = "/workspace/repos/org/repo";
	const executionCwds: string[] = [];
	const controller = computer(
		"repository-cwd-after-deadline",
		{
			open: async (_preparation, _generation, _work, confirmed) => {
				provisioned++;
				const receipt = { ok: true, leaseId: "checkout-once" };
				await confirmed?.(receipt);
				return receipt;
			},
			status: async () =>
				checkoutReady
					? { ...(await actions.status()), repoSync: { workdir: repo } }
					: { ok: true, readiness: { toolsReady: false, repoReady: false } },
			files: async () => assert.fail("cold write must not reach the provider"),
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
	const write = await rec(
		controller.file("write", { path: "pending.txt", content: "not yet" }),
	);
	assert.equal(write.executed, false);
	checkoutReady = true;
	await controller.exec({ command: "git status" });
	await controller.exec({ command: "pwd", cwd: "/workspace/explicit" });
	assert.deepEqual(executionCwds, [repo, "/workspace/explicit"]);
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
		const work = {
			workItemId: "fictional-work",
			attemptId: "fictional-attempt",
			tediId: "fictional-tedi",
		};
		let warming = false;
		let provisions = 0;
		let nativeReads = 0;
		let effects = 0;
		const effect = async () => {
			assert.ok(nativeReads >= 3, "no effect before readiness is confirmed");
			effects++;
			return { ok: true };
		};
		const controller = computer(
			scope,
			{
				open: async () => ({ ok: true, leaseId: `fictional-${++provisions}` }),
				status: async (environment, _timeoutMs, refreshNative) => {
					if (warming && refreshNative) {
						nativeReads++;
						if (nativeReads < 3 || recovery === "cold")
							return new Promise(() => {});
					}
					return {
						...(await actions.status()),
						workstationLease: { id: environment.leaseId, ...work },
					};
				},
				files: effect,
				start: effect,
			},
			{
				owner: "fictional-owner",
				acquisition: {
					...deterministicDeadline(10),
					captureAuthority: async () => {
						if (warming && recovery === "late_revoked" && nativeReads === 2)
							throw new Error("Original Work authority was revoked");
						return work;
					},
				},
			},
		);
		await controller.open("repository", `${scope}:open`);
		const selected = (await controller.selected())!;
		values.set(scope, { ...selected, checkedAt: Date.now() - 600_000 });
		warming = true;
		const result =
			operation === "file"
				? controller.file("read", { path: "source.md" })
				: controller.exec({ command: "fictional-read-only-command" }, scope);
		if (recovery === "late_revoked") {
			await assert.rejects(result, /Work authority was revoked/);
		} else {
			const receipt = await rec(result);
			if (recovery === "late") assert.equal(receipt.ok, true);
			else assert.equal(receipt.executed, false);
		}
		assert.equal(effects, recovery === "late" ? 1 : 0);
		if (operation === "exec" && recovery !== "late")
			assert.equal(await controller.hasEffect(scope), false);
		assert.equal(provisions, 1);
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

// Expired leases cannot wake. A new open may replace them despite stale clone
// metadata, but replaying the original tool call cannot.
for (const reopen of [false, true]) {
	let provisions = 0;
	let expired = !reopen;
	const controller = computer(
		`inactive-refresh-${reopen}`,
		{
			open: async () => ({ ok: true, leaseId: `inactive-${++provisions}` }),
			status: async ({ leaseId }, _timeout, refreshNative) => {
				if (leaseId !== "inactive-1" || !expired) return actions.status();
				assert.equal(refreshNative, false, "inactive participant cannot wake");
				return {
					ok: false,
					workstationLease: { status: "expired" },
					...(!reopen && {
						repoSync: { status: "failed", executionState: "terminal" },
					}),
				};
			},
		},
		{ owner: "replacement-owner" },
	);
	if (reopen) {
		await controller.open("repository", "replacement:first");
		expired = true;
		const replay = await rec(
			controller.open("repository", "replacement:first"),
		);
		assert.equal(replay.ok, false);
		assert.equal(provisions, 1, "replay must not replace its confirmed lease");
	}
	const replacement = await rec(
		controller.open("repository", reopen ? "replacement:second" : undefined),
	);
	assert.equal(replacement.ready, true);
	assert.equal((await controller.selected())?.leaseId, "inactive-2");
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
		checkedAt: Date.now() - 600_000,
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
	const provision = Promise.withResolvers<unknown>();
	let provisions = 0;
	const controller = computer(
		scope,
		{
			open: async (_preparation, _generation, _work, confirmed) => {
				provisions++;
				const receipt = await provision.promise;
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
	provision.resolve({ ok: true, leaseId: "too-late" });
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

// Waiting behind an in-flight release belongs to the foreground deadline too.
{
	const release = Promise.withResolvers<unknown>();
	const controller = computer(
		"closing-deadline",
		{
			close: async () => release.promise,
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
	release.resolve({ ok: true, leaseId, leaseStatus: "released" });
	await closing;
}

// A deadline exactly while the old journal proof is revoked cannot return it.
{
	const scope = "replacement-revocation-deadline";
	let pauseRevocation = false;
	const resumeRevocation = Promise.withResolvers<void>();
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
				await resumeRevocation.promise;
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
	resumeRevocation.resolve();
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

// Model exec limits and names are enforced at the schema and tool boundary.
{
	const scratchInputs: unknown[] = [];
	const wrapped = createComputerEnvironmentTools(
		{
			exec: tool({
				inputSchema: z.object({ command: z.string() }),
				execute: async (input) => {
					scratchInputs.push(input);
					return { stdout: "scratch" };
				},
			}),
		},
		computer("deadline-model"),
	);
	const call = (args: unknown) =>
		wrapped.exec!.execute!(args as never, toolCall(crypto.randomUUID()));
	for (const args of [
		{ command: "x".repeat(100_000) },
		{ cwd: "x".repeat(4097) },
		{ env: { EXAMPLE: "x".repeat(8193) } },
		{ env: { "INVALID NAME": "x" } },
		{
			env: Object.fromEntries(
				Array.from({ length: 65 }, (_, index) => [`VAR_${index}`, "x"]),
			),
		},
		{ timeoutMs: 1000 },
		{ killAfterMs: 999 },
		{ killAfterMs: 21_600_001 },
	])
		await assert.rejects(call({ command: "pwd", ...args }), z.ZodError);
	// Facet descriptors persist this same AI SDK JSON Schema conversion.
	const schema = JSON.parse(
		JSON.stringify(asSchema(wrapped.exec!.inputSchema as never).jsonSchema),
	);
	assert.ok(schema.properties.killAfterMs);
	assert.equal(schema.properties.timeoutMs, undefined);
	assert.equal(schema.additionalProperties, false);
	await call({ command: "pwd", killAfterMs: 1000 });
	await call({ command: "pwd" });
	assert.deepEqual(scratchInputs, [
		{ command: "pwd", timeoutMs: 1000 },
		{ command: "pwd" },
	]);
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
	const reject = failure === "rejection" || failure === "setup-rejection";
	let notified = false;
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
				return actions.wait();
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
					notified = true;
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
	assert.equal(notified, false, "retention never notifies early");
	const leaseId = (await controller.selected())!.leaseId;
	assert.equal(
		await retained(leaseId),
		failure === "start" || failure === "wait",
	);
	if (failure === "rejection") assert.equal(result.status, 400);
	if (failure === "setup-rejection")
		assert.equal(result.setupError, setupError);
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
	const controller = computer("guarded-rollback", {
		files: async (_environment, operation, input) => {
			if (operation === "reversible_write")
				return { ok: true, previousContent: "before" };
			assert.equal(operation, "guarded_restore");
			assert.deepEqual(input, {
				path: "/home/tedi/workstation/guarded.txt",
				expectedContent: "approved",
				previousContent: "before",
			});
			return { ok: false, error: "workspace_rollback_conflict" };
		},
	});
	await controller.open("shell");
	const undo = computerEnvironmentWorkspace(scratch, controller);
	const receipt = await undo.writeReversibleFile!("guarded.txt", "approved");
	assert.equal(receipt.previousContent, "before");
	await assert.rejects(
		undo.restoreFile!("guarded.txt", "approved", receipt.previousContent),
		/workspace_rollback_conflict/,
	);
}
