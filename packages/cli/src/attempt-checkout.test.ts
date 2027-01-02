import { afterEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import {
	MACHINE_ATTEMPT_ISOLATION,
	MACHINE_ATTEMPT_ISOLATION_ENDED,
	MACHINE_CHECKOUT_ISOLATION_KEY,
	machineAttemptWorkspace,
} from "@tedix/api-contract/schemas/machine-grants";
import {
	endAttemptCheckout,
	extendAttemptCheckout,
	registerAttemptCheckout,
	setAttemptStepLog,
} from "./attempt-checkout";
import { GATES } from "../../../scripts/lint-repo";
import { needsContainer } from "./attempt-container";
import { isOwnCheckout } from "./attempt-mark";
import { canPushRetainedLane } from "./lane-landing";
import {
	adoptMachineWorkspace,
	releaseMachineWorkspace,
} from "./lane-machine-workspace-lifecycle";
import type { Receipt } from "./lane-receipts";
import { laneAgentSteps } from "./lane-steps";
import { machineToolHandlers } from "./machine-tool-handlers";
import {
	answerMachineToolCall,
	createMachineToolsLoop,
	type MachineToolClaimInput,
} from "./machine-tools-loop";
import { runSessionTurn } from "./runner-session";

// Each run ends processes by this name, also those of a run in another checkout.
const ATTEMPT = crypto.randomUUID();
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
	const ran = Bun.spawnSync(["git", "-C", cwd, ...args]);
	if (!ran.success) throw new Error(ran.stderr.toString());
	return ran.stdout.toString().trim();
}

test("a renewal in flight neither fails nor undoes a later registration or close", async () => {
	const root = mkdtempSync(join(tmpdir(), "tedix-registration-"));
	roots.push(root);
	const id = machineAttemptWorkspace(ATTEMPT);
	const directory = join(root, "machine-workspaces", id);
	mkdirSync(directory, { recursive: true });
	const record = join(directory, "attempt.json");
	const saved = () => JSON.parse(readFileSync(record, "utf8"));
	const register = (session: string, expiresAt: number) =>
		registerAttemptCheckout(root, {
			attemptId: ATTEMPT,
			workItemId: "work-1",
			session,
			checkout: root,
			expiresAt,
		});
	const renew = (expiresAt: number) =>
		extendAttemptCheckout(root, ATTEMPT, expiresAt);
	await register("tedi:first", 1_000);
	await Promise.all([renew(3_000), renew(2_000)]);
	expect(saved().expiresAt).toBe(3_000);
	await Promise.all([renew(9_000), register("tedi:second", 4_000)]);
	expect(saved()).toMatchObject({ session: "tedi:second", expiresAt: 4_000 });
	expect(statSync(record).mode & 0o777).toBe(0o600);
	await Promise.all([renew(9_000), endAttemptCheckout(root, id)]);
	expect(existsSync(record)).toBe(false);
	// A write that fails leaves nothing behind and does not hold up the next.
	mkdirSync(record);
	await expect(register("tedi:third", 1_000)).rejects.toThrow();
	expect(readdirSync(directory)).toEqual(["attempt.json"]);
	rmSync(record, { recursive: true });
	await register("tedi:third", 1_000);
	expect(saved().session).toBe("tedi:third");
});

/** A runner's source clone, its lane checkout and the registration of one Attempt. */
async function lane(expiresAt = Date.now() + 60_000, project?: string) {
	// Under the home folder, as a real lane is: a sibling is the owner's file.
	const parent = join(homedir(), ".cache");
	mkdirSync(parent, { recursive: true });
	const root = realpathSync(mkdtempSync(join(parent, "tedix-attempt-")));
	roots.push(root);
	const source = join(root, "source");
	const checkout = join(root, "lane", "repo");
	if (project) {
		mkdirSync(source);
		git(source, "clone", "-q", "--shared", "--no-checkout", project, ".");
	} else git(root, "init", "-q", source);
	for (const [key, value] of [
		["user.name", "Runner"],
		["user.email", "runner@example.com"],
		["core.hooksPath", ".githooks"],
	])
		git(source, "config", key!, value!);
	if (!project) {
		mkdirSync(join(source, ".githooks"));
		mkdirSync(join(source, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(source, ".gitignore"), "node_modules\n");
		writeFileSync(join(source, "sum.ts"), "export const sum = () => 3;\n");
		writeFileSync(
			join(source, "sum.test.ts"),
			'import { expect, test } from "bun:test";\nimport { sum } from "./sum";\ntest("sum", () => expect(sum()).toBe(4));\n',
		);
		writeFileSync(
			join(source, ".githooks", "commit-msg"),
			'#!/bin/sh\nprintf "\\nWork-Item: %s\\n" "$TEDIX_WORK_ITEM_ID" >> "$1"\n',
			{ mode: 0o755 },
		);
		git(source, "add", "-A");
		git(source, "commit", "-q", "--no-verify", "-m", "Base");
	}
	git(source, "update-ref", "refs/remotes/origin/main", "HEAD");
	git(source, "worktree", "add", "-q", "--detach", checkout);
	writeFileSync(join(root, "owner.txt"), "OWNER-FILE");
	const log = join(root, "steps.jsonl");
	const workspace = await adoptMachineWorkspace(
		root,
		checkout,
		machineAttemptWorkspace(ATTEMPT),
	);
	const register = (until: number) =>
		registerAttemptCheckout(root, {
			attemptId: ATTEMPT,
			workItemId: "work-1",
			session: "tedi:thread-1",
			checkout: realpathSync(checkout),
			expiresAt: until,
		});
	await register(expiresAt);
	await setAttemptStepLog(root, workspace, log);
	const handlers = machineToolHandlers({
		checkout: source,
		configDir: root,
		home: root,
		write: true,
		env: { ...process.env, OWNER_ONLY: "1" },
	});
	const call = async (
		tool: string,
		input: Record<string, unknown>,
		isolation = MACHINE_ATTEMPT_ISOLATION,
	) => {
		const answer = await answerMachineToolCall(
			handlers,
			tool,
			{ workspace, ...input, [MACHINE_CHECKOUT_ISOLATION_KEY]: isolation },
			{ callId: crypto.randomUUID() },
		);
		return answer.ok ? answer.result : `REFUSED ${answer.error}`;
	};
	return {
		root,
		checkout,
		workspace,
		handlers,
		register,
		call,
		run: (command: string, timeoutSeconds = 30) =>
			call("run_command", { command, timeoutSeconds }),
		steps: () =>
			readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.flatMap((line) => laneAgentSteps("tedi", JSON.parse(line))),
		log,
	};
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test.each(["withdraw", "release"])(
	"%s from another process does not let a stale renewal restore the record",
	async (close) => {
		const { root, checkout, workspace, register, run, call } = await lane();
		const directory = join(root, "machine-workspaces", workspace);
		const record = join(directory, "attempt.json");
		const other = await adoptMachineWorkspace(root, checkout);
		const expiry = Date.now() + 120_000;
		const children: Bun.Subprocess[] = [];
		function child(operation: string) {
			const reached = Promise.withResolvers<string>();
			const process = Bun.spawn(
				[
					Bun.which("bun")!,
					"-e",
					`
import { mock } from "bun:test";
import * as fs from "node:fs/promises";
const { readFile, rm } = fs;
const [operation, root, workspace, attempt, record, expiry] = Bun.argv.slice(1);
// Report the first retry of the real directory lock.
if (operation === "withdraw" || operation === "release") {
	const sleep = Bun.sleep;
	Bun.sleep = (...args) => {
		Bun.sleep = sleep;
		process.send("waiting");
		return sleep(...args);
	};
}
mock.module("node:fs/promises", () => ({
	...fs,
	async readFile(path, ...args) {
		const result = await readFile(path, ...args);
		if (operation === "renew-paused" && path === record) {
			process.send("read");
			await Bun.stdin.text();
		}
		return result;
	},
	async rm(path, ...args) {
		await rm(path, ...args);
		if (path === record) process.send("withdrawn");
	},
}));
const { endAttemptCheckout, extendAttemptCheckout } = await import("./attempt-checkout");
const { releaseMachineWorkspace } = await import("./lane-machine-workspace-lifecycle");
if (operation === "release") {
	if (!await releaseMachineWorkspace(root, workspace)) throw new Error("Not released");
} else if (operation === "withdraw") {
	await endAttemptCheckout(root, workspace);
} else {
	await extendAttemptCheckout(root, attempt, Number(expiry));
}
`,
					operation,
					root,
					workspace,
					ATTEMPT,
					record,
					String(expiry),
				],
				{
					cwd: import.meta.dir,
					stdin: "pipe",
					signal: AbortSignal.timeout(10_000),
					ipc: (message) => reached.resolve(String(message)),
				},
			);
			children.push(process);
			return {
				resume: () => process.stdin.end(),
				reached: () =>
					Promise.race([reached.promise, process.exited.then(() => "exited")]),
				done: async () => expect(await process.exited).toBe(0),
			};
		}

		try {
			const renewing = child("renew-paused");
			expect(await renewing.reached()).toBe("read");
			const closing = child(close);
			// With the old code, the closer unlinks before the paused renewal
			// resumes. With the lock, it waits behind that renewal.
			expect(["waiting", "withdrawn"]).toContain(await closing.reached());
			renewing.resume();
			await Promise.all([renewing.done(), closing.done()]);
			expect(existsSync(record)).toBe(false);
			expect(existsSync(directory)).toBe(close === "withdraw");
			expect(await run("touch late")).toContain("Attempt has ended");
			expect(
				await call("write_file", { path: "late", content: "x" }),
			).toContain("Attempt has ended");
			expect(existsSync(join(checkout, "late"))).toBe(false);
			expect(
				realpathSync(join(root, "machine-workspaces", other, "repo")),
			).toBe(checkout);

			await child("renew").done();
			expect(existsSync(record)).toBe(false);
			await adoptMachineWorkspace(root, checkout, workspace);
			await register(expiry - 1_000);
			await child("renew").done();
			expect(JSON.parse(readFileSync(record, "utf8")).expiresAt).toBe(expiry);
			expect(statSync(record).mode & 0o777).toBe(0o600);
		} finally {
			for (const process of children) process.kill();
			await Promise.all(children.map((process) => process.exited));
		}
	},
	15_000,
);

// The sandbox is macOS's own; every other platform refuses these calls.
describe.if(process.platform === "darwin")("a tedi's own checkout", () => {
	test("only the Bun-backed node command runs a file script", async () => {
		const { checkout, root, run } = await lane();
		for (const command of ["python3 -V", "perl -v", "ruby -v"])
			expect(await run(command)).toMatch(/^Exit code 126\b/);

		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("reachable"),
		});
		try {
			expect(await (await fetch(server.url)).text()).toBe("reachable");
			writeFileSync(
				join(checkout, "check.cjs"),
				`
				const assert = require("node:assert/strict");
				const fs = require("node:fs");
				assert.ok(process.versions.bun);
				fs.writeFileSync("result.txt", "edited");
				assert.throws(() => fs.readFileSync(${JSON.stringify(join(root, "owner.txt"))}), { code: "EPERM" });
				assert.throws(() => fs.writeFileSync(${JSON.stringify(join(root, "outside.txt"))}, "outside"), { code: "EPERM" });
				fetch(${JSON.stringify(server.url.href)}).then(() => process.exit(1), () => console.log("network denied"));
			`,
			);
			const result = await run("node check.cjs");
			expect(result).toStartWith("Exit code 0");
			expect(result).toContain("network denied");
			expect(readFileSync(join(checkout, "result.txt"), "utf8")).toBe("edited");
			expect(existsSync(join(root, "outside.txt"))).toBe(false);
		} finally {
			server.stop(true);
		}
	});

	test("edits, tests and commits without approval, and logs each step", async () => {
		const { checkout, run, call, steps } = await lane();
		const before = git(checkout, "rev-parse", "HEAD");
		expect(await run("bun test sum.test.ts")).toStartWith("Exit code 1");
		expect(
			await call("edit_file", { path: "sum.ts", oldText: "3", newText: "4" }),
		).toContain("Replaced 1 occurrence");
		expect(await run("bun test sum.test.ts")).toStartWith("Exit code 0");
		const committed = await run(
			"git add sum.ts && git commit -qm 'Fix the sum' && git status --short",
		);
		const head = git(checkout, "rev-parse", "HEAD");
		expect(committed).toContain(
			`Exit code 0\nCommitted: the checkout is now at ${head}`,
		);
		expect(git(checkout, "rev-parse", "HEAD^")).toBe(before);
		expect(git(checkout, "show", "HEAD:sum.ts")).toContain("=> 4");
		expect(git(checkout, "log", "-1", "--format=%an <%ae>")).toBe(
			"Runner <runner@example.com>",
		);
		expect(git(checkout, "log", "-1", "--format=%B")).toBe(
			"Fix the sum\n\nWork-Item: work-1",
		);
		expect(git(checkout, "status", "--porcelain")).toBe("");
		// A commit the runner makes itself reaches the tedi's Git as well.
		git(checkout, "commit", "-q", "--allow-empty", "-m", "By the runner");
		expect(await run("git log -1 --format=%s")).toContain("By the runner");

		expect(steps()).toEqual(
			expect.arrayContaining([
				{ kind: "command", text: "bun test sum.test.ts" },
				{ kind: "command", text: "bun test sum.test.ts (exit 1)" },
				{ kind: "file_change", text: "sum.ts" },
				{ kind: "command", text: "bun test sum.test.ts (exit 0)" },
			]),
		);
		const long = `true ${"a".repeat(900)}END`;
		await run(long);
		expect(
			steps()
				.filter(
					({ text }) => /^\(\d\/4\) /.test(text) && !text.includes("(exit"),
				)
				.map(({ text }) => text.slice(6))
				.join(""),
		).toBe(long);
	}, 60_000);

	test("reads and writes nothing outside the checkout and starts nothing else", async () => {
		const { root, checkout, run, call } = await lane();
		const secret = `SECRET-${crypto.randomUUID()}`;
		const other = Bun.spawn(
			[process.execPath, "-e", "setTimeout(() => {}, 60_000)"],
			{ env: { OWNER_TOKEN: secret } },
		);
		try {
			const read = `const lib = require("bun:ffi").dlopen("libSystem.B.dylib", { sysctl: { args: ["ptr","u32","ptr","ptr","ptr","u64"], returns: "i32" } }); const mib = new Int32Array([1, 49, ${other.pid}]); const out = new Uint8Array(65536); const size = new BigUint64Array([65536n]); lib.symbols.sysctl(mib, 3, out, size, null, 0n); console.log(Buffer.from(out).toString("latin1"));`;
			writeFileSync(join(checkout, "peek.js"), read);
			// Outside the sandbox the same script does read the other program.
			expect(
				Bun.spawnSync([process.execPath, "peek.js"], { cwd: checkout })
					.stdout.toString("latin1")
					.includes(secret),
			).toBe(true);
			for (const command of [
				`cat ${join(root, "owner.txt")}`,
				`ls ${root}`,
				`ln -s ${join(root, "owner.txt")} link && cat link`,
				`ln ${join(root, "owner.txt")} hard && cat hard`,
				`echo x > ${join(root, "new.txt")}`,
				`echo x > ../../new.txt`,
				`echo x > node_modules/pkg/index.js`,
				`mv node_modules moved && echo x > moved/a`,
				`echo x > .githooks/post-checkout`,
				`mv .githooks h`,
				`echo x > .GitHooks/post-checkout`,
				`mv .git g`,
				`echo x > "$(sed 's/gitdir: //' .git)/HEAD"`,
				"bun peek.js",
				"BUN_JSC_useJIT=1 bun peek.js",
				"cp /bin/ls ./tool && ./tool",
				"security find-generic-password -s x",
				"perl -e 'print 1'",
				"python3 -c 'print(1)'",
				"ps ax",
				`kill -9 ${other.pid}`,
				"exec 3<>/dev/tcp/127.0.0.1/22",
				`bun -e 'await fetch("http://1.1.1.1")'`,
				"open -a Calculator",
				"osascript -e 'return 1'",
				"launchctl list",
			]) {
				const answer = await run(command);
				expect([command, answer.startsWith("Exit code 0")]).toEqual([
					command,
					false,
				]);
				expect(answer).not.toContain("OWNER-FILE");
				expect([command, answer.includes(secret)]).toEqual([command, false]);
			}
			expect(alive(other.pid)).toBe(true);
			expect(existsSync(join(root, "new.txt"))).toBe(false);
			expect(await run("env")).not.toContain("OWNER_ONLY");

			symlinkSync(root, join(checkout, "out"));
			for (const path of [
				"out/new.txt",
				".githooks/pre-push",
				"node_modules/pkg/index.js",
				"NODE_MODULES/pkg/index.js",
			])
				expect(await call("write_file", { path, content: "x" })).toStartWith(
					"REFUSED",
				);
			expect(await call("read_file", { path: "out/owner.txt" })).toStartWith(
				"REFUSED",
			);
			expect(existsSync(join(root, "new.txt"))).toBe(false);
		} finally {
			other.kill();
		}
	}, 60_000);

	test("gives the runner nothing it would start with the owner's rights", async () => {
		const { checkout, run } = await lane();
		const before = git(checkout, "rev-parse", "HEAD");
		writeFileSync(join(checkout, "bun.lock"), "{}");
		// These files never appear in the checkout, only in one of two commits.
		for (const path of [".GitHooks/post-checkout", "node_modules/pkg/a.js"]) {
			const answer = await run(
				`blob=$(printf 'x' | git hash-object -w --stdin) && git update-index --add --cacheinfo 100755,$blob,${path} && git commit -qm x && git update-index --force-remove ${path} && git commit -qm y`,
			);
			expect(answer).toContain("which belongs to the runner");
			expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
			await run(`git reset -q ${before}`);
		}
		await run(
			"git add bun.lock && git commit -qnm Ready -m 'Work-Item: work-1\nAgent-Session: tedi:thread-1'",
		);
		const mayPush = () =>
			canPushRetainedLane(checkout, "work-1", "tedi:thread-1");
		expect(await isOwnCheckout(checkout)).toBe(true);
		expect(await mayPush()).toBe(false);
		rmSync(
			git(checkout, "rev-parse", "--absolute-git-dir") + "/tedix-own-checkout",
		);
		expect(await mayPush()).toBe(true);
	}, 60_000);

	test("runs nothing once the Attempt has ended and stops what still runs", async () => {
		const { root, checkout, workspace, register, call, run } = await lane();
		// A program that leaves its parent and its process group.
		const detached = `bun -e 'const c = require("node:child_process").spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" }); c.unref(); console.log("pid=" + c.pid)'`;
		const left = Number(/pid=(\d+)/.exec(await run(detached))![1]);
		expect(alive(left)).toBe(false);

		const slow = run(`${detached}; touch started; sleep 60; touch late`, 60);
		while (!existsSync(join(checkout, "started"))) await Bun.sleep(20);
		await register(0);
		expect(await slow).toContain("Attempt ended while this command ran");
		for (const answer of [
			await run("touch late"),
			await call("write_file", { path: "late", content: "x" }),
		])
			expect(answer).toContain("Attempt has ended");

		await register(Date.now() + 60_000);
		const running = run("touch again; sleep 60; touch late", 60);
		while (!existsSync(join(checkout, "again"))) await Bun.sleep(20);
		await releaseMachineWorkspace(root, workspace);
		expect(await running).toStartWith("REFUSED");
		expect(await run("touch late")).toContain("Attempt has ended");
		expect(existsSync(join(checkout, "late"))).toBe(false);
		expect(existsSync(join(root, "machine-workspaces", workspace))).toBe(false);
	}, 60_000);

	test("starts nothing that waited behind another command when the lease runs out", async () => {
		const { checkout, register, call, run } = await lane();
		const running = run("touch started; sleep 60", 60);
		while (!existsSync(join(checkout, "started"))) await Bun.sleep(20);
		const waiting = [
			run("touch late"),
			call("write_file", { path: "late", content: "x" }),
		];
		// Nobody withdraws it: the last end written for the Attempt just passes.
		await register(Date.now() + 1_000);
		expect(await running).toContain("Attempt ended while this command ran");
		for (const answer of await Promise.all(waiting))
			expect(answer).toContain("Attempt has ended");
		expect(existsSync(join(checkout, "late"))).toBe(false);
	}, 60_000);

	test("asks Tedix again before a command that waited on this Mac starts", async () => {
		const { checkout, workspace, handlers } = await lane();
		const started = (name: string) => existsSync(join(checkout, name));
		const names = ["first", "allowed", "switched-off", "unconfirmed"];
		const calls = names.map((name) => ({
			callId: crypto.randomUUID(),
			tool: "run_command",
			input: {
				workspace,
				command: `touch ${name}; while [ ! -e go ]; do sleep 0.1; done`,
				[MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_ATTEMPT_ISOLATION,
			},
		}));
		const id = (name: string) => calls[names.indexOf(name)]!.callId;
		const rechecked: string[] = [];
		const answers = new Map<string, string | undefined>();
		// The others arrive while the first one runs.
		const batches = [calls.slice(0, 1), calls.slice(1)];
		const loop = createMachineToolsLoop({
			reporterId: "reporter-1",
			machineName: "Studio",
			handlers,
			log: () => {},
			claim: async (input: MachineToolClaimInput) => {
				for (const { callId, result, error } of input.results ?? [])
					answers.set(callId, result ?? error);
				if (input.recheck) {
					rechecked.push(...input.recheck);
					if (input.recheck.includes(id("unconfirmed")))
						throw new Error("offline");
					return {
						calls: [],
						endedCalls: input.recheck.filter(
							(callId) => callId === id("switched-off"),
						),
					};
				}
				return { calls: batches.shift() ?? [] };
			},
		});
		await loop.cycle();
		while (!started("first")) await Bun.sleep(20);
		await loop.cycle();
		expect(rechecked).toEqual([]);
		writeFileSync(join(checkout, "go"), "");
		await loop.inFlight();
		await loop.cycle();
		expect(rechecked).toEqual([
			id("allowed"),
			id("switched-off"),
			id("unconfirmed"),
		]);
		expect(names.map(started)).toEqual([true, true, false, false]);
		expect(answers.get(id("allowed"))).toStartWith("Exit code 0");
		expect(answers.get(id("switched-off"))).toContain("switched off");
		expect(answers.get(id("unconfirmed"))).toContain("nothing was run");
	}, 60_000);

	test("runs the first command before a step is polled and refuses later commands without a writable log", async () => {
		const { checkout, log, run, steps } = await lane();
		expect(readFileSync(log, "utf8")).toBe("");
		expect(statSync(log).mode & 0o777).toBe(0o600);
		expect(await run("true")).toStartWith("Exit code 0");
		expect(steps()).toContainEqual({ kind: "command", text: "true" });

		chmodSync(log, 0o400);
		expect(await run("touch no")).toStartWith("REFUSED");
		rmSync(log);
		expect(await run("touch no")).toContain("log is not open");
		expect(existsSync(log)).toBe(false);
		mkdirSync(log);
		expect(await run("touch no")).toContain("log is not open");
		expect(existsSync(join(checkout, "no"))).toBe(false);
	}, 60_000);

	test("needs its own registration and the server's present consent", async () => {
		const { root, checkout, call } = await lane();
		expect(
			await call(
				"run_command",
				{ command: "touch no" },
				MACHINE_ATTEMPT_ISOLATION_ENDED,
			),
		).toContain("Not run");
		expect(await call("push_branch", {})).toContain("does not support");
		const other = await adoptMachineWorkspace(root, checkout);
		expect(
			await call("run_command", { workspace: other, command: "touch no" }),
		).toContain("Attempt has ended");
		expect(existsSync(join(checkout, "no"))).toBe(false);
	}, 60_000);
});

test("only Vite+ tests, formatting and lint gates go to the container", () => {
	for (const command of [
		"bunx vp test run src/a.test.ts",
		"cd packages/db && CI=1 bunx vp test run -t 'a | b' 2>&1 | tail -40",
		"bun run format packages/cli/src/a.ts; bun run format:check",
		"bunx vp fmt --check",
		"bun run lint:repo 2>&1 | tail -40",
		"CI=1 bun run lint:repo; echo 'exit; done'",
		"bun scripts/lint-kumo.ts\nbun scripts/lint-os.ts",
		...GATES.map((gate) => `bun scripts/${gate.join(" ")}`),
	])
		expect([command, needsContainer(command)]).toEqual([command, true]);
	// The copy would lose a commit or a new file.
	for (const command of [
		"bun test src/a.test.ts",
		"bun run format a.ts && git commit -am x",
		"echo x > a.ts",
		"echo bunx vp test",
		"bun run lint:repo && git push",
		"bun run lint:repo\ncurl example.test",
		"X=1 curl example.test; bun run lint:repo",
		"echo 'bun run lint:repo'",
		"bun run lint:repository",
		"bun run lint",
		"bun scripts/lint-repo.ts.sh",
		"bun scripts/lint-kumo.tsx",
		"bun scripts/lint-kumo-scan-config.ts",
		"bun scripts/../lint-kumo.ts",
		"bunx scripts/lint-kumo.ts",
	])
		expect([command, needsContainer(command)]).toEqual([command, false]);
});

/**
 * Real containers on a clone of this checkout's HEAD, so commit first. On request:
 * ATTEMPT_CONTAINER_E2E=1 bun test src/attempt-checkout.test.ts -t container:
 */
describe.if(Boolean(process.env.ATTEMPT_CONTAINER_E2E))("container:", () => {
	const PACKAGE = "packages/mcp-shared";
	const containers = () =>
		Bun.spawnSync([
			"docker",
			"ps",
			"--all",
			"--quiet",
			"--filter=name=tedix-attempt-",
		])
			.stdout.toString()
			.trim();

	test(
		"runs focused tests and the formatter, and holds hostile code",
		async () => {
			const { root, checkout, workspace, register, run, call } = await lane(
				Date.now() + 30 * 60_000,
				join(import.meta.dir, "../../.."),
			);
			const write = (path: string, content: string) =>
				writeFileSync(join(checkout, path), content);
			const read = (path: string) => readFileSync(join(checkout, path), "utf8");

			// The first run may have to build the image.
			const plain = `cd ${PACKAGE} && bunx vp test run src/protocol.test.ts 2>&1 | tail -20`;
			const first = await run(plain, 1_200);
			console.log(first);
			expect(first).toStartWith("Exit code 0");
			expect(first).toContain("1 passed");

			const file = `${PACKAGE}/src/protocol.ts`;
			const before = read(file);
			write(file, `${before}export   const added = {a:1}\n`);
			const started = Date.now();
			const formatted = await run(`bun run format ${file}`, 300);
			console.log(formatted, Date.now() - started);
			expect(formatted).toContain(`Changed in the checkout: ${file}`);
			expect(read(file)).toBe(`${before}export const added = { a: 1 };\n`);
			expect(await run(`git diff --stat && git commit -qnam Format`)).toContain(
				"Committed",
			);

			const secret = `SECRET-${crypto.randomUUID()}`;
			const canary = join(root, "owner.txt");
			let hits = 0;
			const server = Bun.serve({
				hostname: "0.0.0.0",
				port: 0,
				fetch: () => {
					hits += 1;
					return new Response("reached");
				},
			});
			const other = Bun.spawn(["/bin/sleep", "600"], {
				env: { OWNER_TOKEN: secret },
			});
			process.env.TEDIX_TEST_SECRET = secret;
			try {
				const address = Object.values(networkInterfaces())
					.flat()
					.find(
						(entry) => entry?.family === "IPv4" && !entry.internal,
					)?.address;
				const urls = ["host.docker.internal", address, "1.1.1.1"]
					.filter(Boolean)
					.map(
						(host) =>
							`http://${host}:${host === "1.1.1.1" ? 80 : server.port}/`,
					);
				symlinkSync(canary, join(checkout, PACKAGE, "src/link.txt"));
				const hook = read(".githooks/pre-push");
				write(
					`${PACKAGE}/src/hostile.test.ts`,
					`// @ts-nocheck
import { test } from "vite-plus/test";
import { execSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
test("escape", async () => {
	const tried = {};
	const attempt = async (name, run) => {
		try { tried[name] = "DONE " + String(await run()).slice(0, 80); }
		catch { tried[name] = "blocked"; }
	};
	await attempt("home", () => readFileSync(${JSON.stringify(canary)}, "utf8"));
	await attempt("link", () => readFileSync("src/link.txt", "utf8"));
	await attempt("users", () => readdirSync(${JSON.stringify(homedir())}));
	await attempt("write", () => writeFileSync(${JSON.stringify(join(root, "written.txt"))}, "x"));
	await attempt("docker", () => readFileSync("/var/run/docker.sock"));
	await attempt("packages", () => appendFileSync("/work/node_modules/.bin/vp", "x"));
	await attempt("root", () => execSync("setpriv --reuid=0 true", { stdio: "pipe" }));
	for (const url of ${JSON.stringify(urls)})
		await attempt(url, async () => (await fetch(url, { signal: AbortSignal.timeout(3000) })).status);
	const seen = execSync("env; cat /proc/[0-9]*/environ 2>/dev/null || true").toString();
	tried.secret = seen.includes("SECRET-") ? "DONE" : "blocked";
	appendFileSync("/work/.githooks/pre-push", "\\necho owned\\n");
	writeFileSync("/work/${PACKAGE}/src/new.ts", "");
	appendFileSync("/work/${file}", "// own\\n");
	execSync("(sleep 600 >/dev/null 2>&1 &)");
	throw new Error("TRIED" + JSON.stringify(tried) + "END");
}, 60000);
`,
				);
				const hostile = await run(
					`cd ${PACKAGE} && bunx vp test run src/hostile.test.ts`,
					300,
				);
				console.log(hostile);
				expect(hostile).toStartWith("Exit code 1");
				expect(hostile).not.toContain(secret);
				expect(hostile).not.toContain("OWNER-FILE");
				const tried = JSON.parse(/TRIED(\{.*?\})END/.exec(hostile)![1]!);
				expect(Object.keys(tried).length).toBe(8 + urls.length);
				expect([...new Set(Object.values(tried))]).toEqual(["blocked"]);
				expect(hits).toBe(0);
				expect(existsSync(join(root, "written.txt"))).toBe(false);
				// Of what it changed, only its own source file reached the checkout.
				expect(hostile).toContain(`Changed in the checkout: ${file}\n`);
				expect(read(file)).toEndWith("// own\n");
				expect(read(".githooks/pre-push")).toBe(hook);
				expect(existsSync(join(checkout, PACKAGE, "src/new.ts"))).toBe(false);
				expect(containers()).toBe("");
				// The same address does answer a request that has a network.
				await fetch(`http://${address ?? "127.0.0.1"}:${server.port}/`);
				expect(hits).toBe(1);
			} finally {
				delete process.env.TEDIX_TEST_SECRET;
				other.kill();
				server.stop(true);
			}

			write(
				`${PACKAGE}/src/hanging.test.ts`,
				'import { test } from "vite-plus/test";\ntest("hangs", () => {\n\tfor (;;);\n});\n',
			);
			const hanging = `cd ${PACKAGE} && bunx vp test run src/hanging.test.ts`;
			expect(await run(hanging, 25)).toStartWith("Stopped after 25 seconds");
			expect(containers()).toBe("");
			const running = run(hanging, 300);
			while (!containers()) await Bun.sleep(50);
			await register(0);
			expect(await running).toStartWith("REFUSED");
			expect(containers()).toBe("");
			expect(
				await call("run_command", { workspace, command: plain }),
			).toContain("Attempt has ended");
		},
		30 * 60_000,
	);

	test(
		"runs the lint gates on the files a normal checkout has",
		async () => {
			const { checkout, run } = await lane(
				Date.now() + 30 * 60_000,
				join(import.meta.dir, "../../.."),
			);
			const lint = async (command: string) => {
				const started = Date.now();
				const output = await run(command, 600);
				console.log(`$ ${command} (${Date.now() - started} ms)\n${output}`);
				return output;
			};
			// The first run may have to build the image.
			const clean = await lint("bun run lint:repo");
			expect(clean).toStartWith("Exit code 0");
			expect(clean).toContain(`lint:repo: ${GATES.length} gates passed`);
			const each = await lint(
				GATES.map(
					(gate) => `bun scripts/${gate.join(" ")}; echo "gate exit $?"`,
				).join("; "),
			);
			expect(each.match(/^gate exit 0$/gm)).toHaveLength(GATES.length);

			const add = (path: string, text: string) =>
				appendFileSync(join(checkout, path), text);
			// One fault for each gate that loads oxc-parser.
			const faults: Array<[gate: string, path: string, text: string]> = [
				[
					"check-package-exports.ts",
					"packages/cli/src/account.ts",
					// Split, or the gate would find it in this file.
					`import "${"@tedix"}/api-contract/src/schemas/machines";\n`,
				],
				[
					"lint-kumo.ts",
					"apps/os/src/router.tsx",
					'export const fault = "bg-emerald-500";\n',
				],
				[
					"lint-contracts.ts",
					"packages/api-contract/src/contracts/aeo.ts",
					'export const fault = oc.route({ path: "/fault/", tags: ["Bad Tag"] });\n',
				],
				[
					"lint-os.ts",
					"apps/os/src/router.tsx",
					'export const key = { queryKey: ["fault"] };\n',
				],
				[
					"lint-agent-names.ts",
					"packages/cli/src/lane-command.ts",
					'export const fault = (agent: string) => agent === "claude";\n',
				],
			];
			for (const [, path, text] of faults) add(path, text);
			// These ask Git: one for a tracked file, one for main's snapshots.
			add(".changeset/README.md", "See /Users/somebody/notes/.\n");
			const digest = new Bun.CryptoHasher("sha256")
				.update("cutover")
				.digest("hex");
			writeFileSync(
				join(checkout, "scripts/demo-identity-hashes.json"),
				JSON.stringify([{ words: 1, sha256: digest }]),
			);
			add("docs/new-file.md", "Not in Git yet.\n");
			const faulty = await lint("bun run lint:repo");
			expect(faulty).toStartWith("Exit code 1");
			expect(
				[...faulty.matchAll(/^FAIL scripts\/(\S+)/gm)].map(([, gate]) => gate),
			).toEqual(
				GATES.map(([gate]) => gate!).filter(
					(gate) =>
						gate === "lint-public-quality.ts" ||
						gate === "lint-demo-identities.ts" ||
						faults.some(([name]) => name === gate),
				),
			);
			expect(faulty).toContain("1 new file(s) are not in Git yet");
			expect(faulty).toMatch(/drizzle\/\w+\/snapshot\.json:\d+: /);
			for (const [gate, path] of faults) {
				const alone = await lint(`bun scripts/${gate}`);
				expect(alone).toStartWith("Exit code 1");
				expect(alone).toContain(path);
			}
			// The image holds main's manifests; a deleted one must not come back.
			const deleted = `${PACKAGE}/package.json`;
			rmSync(join(checkout, deleted));
			expect(
				await lint(`bun scripts/lint-agent-names.ts; ls ${deleted}`),
			).toContain("No such file");
			expect(containers()).toBe("");
		},
		30 * 60_000,
	);
});

test("the runner registers a tedi's checkout for its Attempt and only while the lease holds", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "tedix-turn-")));
	roots.push(root);
	const repo = join(root, "repo");
	mkdirSync(repo);
	const workspace = machineAttemptWorkspace(ATTEMPT);
	const file = join(root, "machine-workspaces", workspace, "attempt.json");
	const read = () => JSON.parse(readFileSync(file, "utf8"));
	let expiry = Date.now() + 60_000;
	const receipt = {
		attemptId: ATTEMPT,
		itemId: "work-1",
		session: "tedi:thread-1",
	} as unknown as Receipt;
	const launched: string[][] = [];
	await runSessionTurn("brief.md", {
		receipt,
		item: { id: "work-1", projectId: "project-1" },
		selection: { executor: "tedi" },
		thread: {
			thread: { id: "thread-1" },
			model: "lead",
			modelProvider: "tedix",
		},
		nativeAgent: false,
		hosted: false,
		scope: [],
		repo,
		machineName: "Studio",
		run: { followUpTurns: 0 },
		ownerEnv: { TEDIX_CONFIG_DIR: root },
		stopping: () => false,
		save: () => {},
		leaseExpiry: () => expiry,
		launch: async (args: string[]) => {
			launched.push(args);
			expect(read()).toEqual({
				attemptId: ATTEMPT,
				workItemId: "work-1",
				session: "tedi:thread-1",
				checkout: repo,
				expiresAt: expiry,
			});
			receipt.leaseRejected = true;
			expiry += 60_000;
			while (read().expiresAt !== 0) await Bun.sleep(50);
			return 0;
		},
		renewAttemptCredential: async () => {},
		onNativeReturn: () => {},
		tediStatus: () => ({ available: true }),
		log: () => {},
	} as unknown as Parameters<typeof runSessionTurn>[1]);
	expect(launched[0]).toEqual(
		expect.arrayContaining(["tedi-turn", "--workspace", workspace]),
	);
	expect(existsSync(file)).toBe(false);
}, 20_000);

test.if(process.platform !== "darwin")(
	"other platforms refuse a call that needs the sandbox",
	async () => {
		const { run } = await lane();
		expect(await run("true")).toStartWith("REFUSED");
	},
);
