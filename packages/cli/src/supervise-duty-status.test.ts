import { afterEach, expect, test } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DUTY_STATUS_FILE,
	readAvailableDutyStatuses,
	readDutyStatuses,
	recordDutyStatus,
} from "./supervise-duty-status";

const directories: string[] = [];
afterEach(() => {
	for (const path of directories.splice(0))
		rmSync(path, { recursive: true, force: true });
});
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "duty-status-"));
	directories.push(dir);
	return { env: { TEDIX_CONFIG_DIR: dir }, path: join(dir, DUTY_STATUS_FILE) };
}
const identity = {
	id: "fixture",
	kind: "service" as const,
	workspace: "fixture",
	organization: "org_fixture",
	executor: "codex",
};

test("updating one duty retains other duties and expires restart history", () => {
	const f = fixture();
	recordDutyStatus(
		f.env,
		identity,
		{ restarts: [0, 3_600_000], lastExitCode: 9 },
		3_600_001,
	);
	recordDutyStatus(
		f.env,
		{ ...identity, id: "lead", kind: "task" },
		{ state: "running" },
		3_600_002,
	);
	recordDutyStatus(f.env, identity, { state: "waiting" }, 3_600_003);
	expect(readDutyStatuses(f.env)).toHaveLength(2);
	expect(readDutyStatuses(f.env)[0]).toMatchObject({
		restarts: [3_600_000],
		lastExitCode: 9,
		state: "waiting",
	});
});

test("the next save quarantines a truncated file and logs the reason once", () => {
	const f = fixture();
	const truncated = '{"version":1,"duties":[{"id":"cut off';
	writeFileSync(f.path, truncated);
	const logs: string[] = [];
	const log = (line: string) => logs.push(line);

	const first = recordDutyStatus(
		f.env,
		identity,
		{ state: "running" },
		1000,
		log,
	);
	expect(readDutyStatuses(f.env)).toEqual([first]);
	const next = recordDutyStatus(
		f.env,
		identity,
		{ state: "waiting" },
		2000,
		log,
	);
	expect(readDutyStatuses(f.env)).toEqual([next]);

	const dir = f.env.TEDIX_CONFIG_DIR;
	const backups = readdirSync(dir).filter((name) =>
		name.startsWith(`${DUTY_STATUS_FILE}.corrupt-1000`),
	);
	expect(backups).toHaveLength(1);
	expect(readFileSync(join(dir, backups[0]!), "utf8")).toBe(truncated);
	expect(logs).toHaveLength(1);
	expect(logs[0]).toContain("invalid JSON");
	expect(logs[0]).toContain(backups[0]!);
});

test("a retry waiting to start is not counted as an actual restart", () => {
	const f = fixture();
	recordDutyStatus(
		f.env,
		identity,
		{ lastRunAt: new Date(1000).toISOString(), state: "running" },
		1000,
	);
	recordDutyStatus(f.env, identity, { exits: [2000], state: "waiting" }, 2000);
	expect(readDutyStatuses(f.env)[0]?.restarts).toEqual([]);
	recordDutyStatus(
		f.env,
		identity,
		{ lastRunAt: new Date(3000).toISOString(), state: "running" },
		3000,
	);
	expect(readDutyStatuses(f.env)[0]?.restarts).toEqual([3000]);
});

test("a continuing problem retains its first observation until explicitly cleared", () => {
	const f = fixture();
	const first = recordDutyStatus(
		f.env,
		identity,
		{ lastProblem: "Runner exited" },
		1000,
	);
	recordDutyStatus(f.env, identity, { state: "running" }, 2000);
	const next = recordDutyStatus(
		f.env,
		identity,
		{ lastProblem: "Runner exited again" },
		3000,
	);
	expect(next.problemSince).toBe(first.problemSince);
	expect(
		recordDutyStatus(f.env, identity, { lastProblem: null }, 4000).problemSince,
	).toBeNull();
});

test("readAvailableDutyStatuses salvages complete entries from truncated or NUL-padded files without throwing", () => {
	const f = fixture();
	recordDutyStatus(
		f.env,
		identity,
		{ state: "running", lastProblem: "Runner stalled" },
		1000,
	);
	recordDutyStatus(
		f.env,
		{ ...identity, id: "second", executor: "antigravity" },
		{ state: "waiting", lastProblem: "Quota window exhausted" },
		2000,
	);
	const valid = readFileSync(f.path, "utf8");
	writeFileSync(f.path, `${valid.slice(0, -18)}\0\0\0\0`);
	expect(() => readDutyStatuses(f.env)).toThrow();
	const recovered = readAvailableDutyStatuses(f.env);
	expect(recovered).toHaveLength(1);
	expect(recovered[0]?.id).toBe("fixture");
});
