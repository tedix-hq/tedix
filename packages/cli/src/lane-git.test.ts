import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit, withPublishBudget } from "./lane-git";

test("publishing retries a timed-out Git status with a longer limit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-slow-git-"));
	try {
		const git = Bun.which("git")!;
		expect(Bun.spawnSync([git, "init", "--quiet", dir]).exitCode).toBe(0);
		writeFileSync(join(dir, "pending.txt"), "");
		writeFileSync(
			join(dir, "git"),
			`#!/bin/sh
if [ ! -e "$RETRY_MARK" ]; then
	touch "$RETRY_MARK"
	exec /bin/sleep 10
fi
exec "$REAL_GIT" "$@"
`,
			{ mode: 0o755 },
		);
		const messages: string[] = [];
		const status = await withPublishBudget(
			() =>
				runGit(["-C", dir, "status", "--porcelain"], {
					timeout: 600,
					env: {
						...process.env,
						PATH: `${dir}:${process.env.PATH}`,
						RETRY_MARK: join(dir, "attempted"),
						REAL_GIT: git,
					},
				}),
			(message) => messages.push(message),
		);
		expect(status).toContain("?? pending.txt");
		expect(messages).toEqual([
			expect.stringMatching(
				/git status --porcelain timed out after .* s .*trying this read again/,
			),
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
