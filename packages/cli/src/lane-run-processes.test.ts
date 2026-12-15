import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { stopRunFolderProcesses } from "./lane-run-processes";

const base = realpathSync(mkdtempSync(join(tmpdir(), "tedix-run-processes-")));
const children: number[] = [];
afterAll(() => {
	for (const pid of children)
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	rmSync(base, { recursive: true, force: true });
});

function start(cwd: string, script: string) {
	const child = spawn(process.execPath, ["-e", script], {
		cwd,
		detached: true,
		stdio: "ignore",
	});
	child.unref();
	children.push(child.pid!);
	return child.pid!;
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("stops processes working in a settled run folder, not those beside it", async () => {
	const run = join(base, "runs", "item-1");
	const sibling = join(base, "runs", "item-10");
	const outside = join(base, "elsewhere");
	for (const dir of [join(run, "repo", "app"), sibling, outside])
		mkdirSync(dir, { recursive: true });
	const wait = "setInterval(() => {}, 1000)";
	const stubborn = `process.on("SIGTERM", () => {}); ${wait}`;
	const watcher = start(join(run, "repo", "app"), wait);
	const ignoresTerm = start(run, stubborn);
	const sameNamePrefix = start(sibling, wait);
	const elsewhere = start(outside, wait);
	await new Promise((done) => setTimeout(done, 500));

	const stopped = await stopRunFolderProcesses(run, 500);

	expect(stopped.map(({ pid }) => pid).sort()).toEqual(
		[watcher, ignoresTerm].sort(),
	);
	await new Promise((done) => setTimeout(done, 200));
	expect(alive(watcher)).toBe(false);
	expect(alive(ignoresTerm)).toBe(false);
	expect(alive(sameNamePrefix)).toBe(true);
	expect(alive(elsewhere)).toBe(true);
});
