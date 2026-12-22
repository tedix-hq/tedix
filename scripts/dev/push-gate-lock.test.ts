import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function git(cwd: string, ...args: string[]) {
	const result = Bun.spawnSync(["git", ...args], { cwd });
	expect(result.exitCode).toBe(0);
}

const runner = new URL("./push-gate-lock.py", import.meta.url).pathname;

test("gate runners serialize across shared worktrees without a writable home and preserve failures", async () => {
	const home = mkdtempSync(join(tmpdir(), "push-gate-lock-"));
	git(home, "init", "--quiet");
	git(
		home,
		"-c",
		"user.name=Example",
		"-c",
		"user.email=example@example.invalid",
		"commit",
		"--quiet",
		"--allow-empty",
		"-m",
		"fixture",
	);
	const worktree = join(home, "linked");
	git(home, "worktree", "add", "--quiet", "--detach", worktree);
	const events = join(home, "events");
	const gate = join(home, "gate.sh");
	writeFileSync(
		gate,
		'echo "start $1" >> "$2"\nsleep 0.2\necho "end $1" >> "$2"\nexit "$1"\n',
	);
	const children = [home, worktree].map((cwd, status) =>
		Bun.spawn(["python3", runner, gate, String(status), events], {
			cwd,
			env: { ...process.env, HOME: "/dev/null" },
			stdout: "ignore",
			stderr: "ignore",
		}),
	);
	try {
		expect(await Promise.all(children.map((child) => child.exited))).toEqual([
			0, 1,
		]);
		const lines = readFileSync(events, "utf8").trim().split("\n");
		expect([
			["start 0", "end 0", "start 1", "end 1"],
			["start 1", "end 1", "start 0", "end 0"],
		]).toContainEqual(lines);
	} finally {
		for (const child of children) child.kill();
		rmSync(home, { recursive: true, force: true });
	}
});
