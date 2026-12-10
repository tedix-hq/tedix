import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDutyStatuses } from "./supervise-duty-status";
import {
	hasRetainedRunners,
	RUNNERS_FILE,
	type RunnerChild,
	RunnerDuties,
	type RunnerDuty,
	runnerKey,
} from "./supervise-runners";
const runner = (extra: Partial<RunnerDuty> = {}): RunnerDuty => ({
	workspace: "fixture",
	organization: "org_fixture",
	executor: "codex",
	rules: "runner-rules",
	repo: "/repo/fixture",
	coordinated: false,
	acceptProposed: false,
	enabled: true,
	...extra,
});

let config: string;
beforeEach(() => {
	config = mkdtempSync(join(tmpdir(), "tedix-runners-"));
});
afterEach(() => rmSync(config, { recursive: true, force: true }));

describe("running the dispatchers", () => {
	type Fake = RunnerChild & {
		args: string[];
		exit: (code: number) => void;
		signal?: string;
	};
	function setup(identity = (_pid: number) => "fixture-process-identity") {
		const env = { TEDIX_CONFIG_DIR: config };
		let now = 1_000_000;
		let nextPid = 100;
		const spawned: Fake[] = [];
		const lines: string[] = [];
		const killed: number[] = [];
		const duties = new RunnerDuties({
			env,
			identity,
			runnerProcess: () => true,
			kill: (pid) => killed.push(pid),
			now: () => now,
			log: (line) => lines.push(line),
			program: () => ["/bin/tedix", []],
			spawn: (_command, args) => {
				let listener: ((code: number | null) => void) | undefined;
				const child: Fake = {
					pid: nextPid++,
					args,
					onExit: (l) => {
						listener = l;
					},
					stop: (signal) => {
						child.signal = signal;
						child.exit(143);
					},
					exit: (code) => listener?.(code),
				};
				spawned.push(child);
				return child;
			},
		});
		const write = (runners: RunnerDuty[]) =>
			writeFileSync(
				join(config, RUNNERS_FILE),
				JSON.stringify({ version: 1, runners }),
			);
		return {
			env,
			duties,
			spawned,
			lines,
			killed,
			write,
			advance: (ms: number) => {
				now += ms;
			},
			now: () => now,
			childFile: (l: RunnerDuty) =>
				join(config, "supervisor", "runners", `${runnerKey(l)}.json`),
		};
	}

	test("adopts a child that outlived the previous supervisor instead of starting a second one", () => {
		const f = setup();
		f.write([runner()]);
		expect(hasRetainedRunners(f.env)).toBe(false);
		mkdirSync(join(config, "supervisor", "runners"), { recursive: true });
		writeFileSync(
			f.childFile(runner()),
			JSON.stringify({
				pid: process.pid,
				startedAt: 1,
				identity: "fixture-process-identity",
			}),
		);
		expect(hasRetainedRunners(f.env)).toBe(true);
		f.duties.tick();
		expect(f.spawned).toHaveLength(0);
		expect(f.lines[0]).toContain(`codex adopted (pid ${process.pid})`);
		expect(f.duties.status()[0]!.pid).toBe(process.pid);
	});

	test("a live legacy or reused PID is held as unknown, never adopted or stopped", () => {
		for (const identity of [undefined, "old-process-identity"]) {
			const f = setup();
			f.write([runner()]);
			mkdirSync(join(config, "supervisor", "runners"), { recursive: true });
			writeFileSync(
				f.childFile(runner()),
				JSON.stringify({ pid: process.pid, startedAt: 1, identity }),
			);
			f.duties.tick();
			expect(f.spawned).toHaveLength(0);
			expect(f.duties.status()).toEqual([]);
			expect(readDutyStatuses(f.env)[0]?.state).toBe("unknown");
			f.duties.stop();
			expect(existsSync(f.childFile(runner()))).toBe(true);
		}
	});
});
