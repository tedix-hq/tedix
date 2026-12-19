import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { gitRunner } from "./neighbour-git";

test("a stalled Git fetch times out and neighbours scans the on-disk refs", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "tedix-neighbours-"));
	const originalPath = process.env.PATH;
	const path = [cwd, originalPath].filter(Boolean).join(delimiter);
	try {
		writeFileSync(
			join(cwd, "git"),
			`#!/bin/sh
case "$1" in
	fetch) exec /bin/sleep 40 ;;
	for-each-ref) printf '%s\\n' refs/remotes/origin/main ;;
	log) exit 0 ;;
	*) exit 1 ;;
esac
`,
			{ mode: 0o755 },
		);

		// Exercise both entry points concurrently at the real fetch timeout.
		const cli = Bun.spawn(
			[process.execPath, join(import.meta.dir, "neighbours.ts"), "--fetch"],
			{ cwd, env: { ...process.env, PATH: path }, stdout: "pipe" },
		);
		try {
			try {
				process.env.PATH = path;
				const started = performance.now();
				expect(() => gitRunner(cwd)(["fetch"])).toThrow(/ETIMEDOUT/);
				expect(performance.now() - started).toBeLessThan(35_000);
			} finally {
				if (originalPath === undefined) delete process.env.PATH;
				else process.env.PATH = originalPath;
			}

			const output = await new Response(cli.stdout).text();
			expect(await cli.exited).toBe(0);
			expect(output).toContain(
				"--fetch failed; scanning the refs already on disk.",
			);
			expect(output).toContain("1 remote-tracking ref");
		} finally {
			await cli.exited;
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}, 45_000);
