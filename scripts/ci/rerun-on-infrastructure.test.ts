import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function runSuite(body: string) {
	const dir = mkdtempSync(join(tmpdir(), "infra-rerun-"));
	const counter = join(dir, "count");
	const suite = join(dir, "suite.sh");
	try {
		writeFileSync(counter, "0");
		writeFileSync(
			suite,
			`n=$(($(cat "${counter}") + 1)); echo $n > "${counter}"\n${body}\n`,
		);
		const result = spawnSync(
			"node",
			[
				join(import.meta.dirname, "rerun-on-infrastructure.mjs"),
				"--",
				"bash",
				suite,
			],
			{
				env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
			},
		);
		return {
			status: result.status,
			attempts: Number(readFileSync(counter, "utf8")),
		};
	} finally {
		rmSync(dir, { recursive: true });
	}
}

test("returns the failed rerun's exit status after exactly one retry", () => {
	const result = runSuite(`
if [ "$n" = 1 ]; then
	echo "Feed test server did not start" >&2
	exit 3
fi
exit 5
`);
	expect(result).toEqual({ status: 5, attempts: 2 });
});

test("never reruns mixed infrastructure and assertion output", () => {
	const result = runSuite(`
if [ "$n" = 1 ]; then
	echo "AssertionError: wrong colour" >&2
	echo "Feed test server did not start" >&2
	exit 7
fi
`);
	expect(result).toEqual({ status: 7, attempts: 1 });
});
