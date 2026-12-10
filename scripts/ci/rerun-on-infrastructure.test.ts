import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function runSuite(body: string) {
	const dir = mkdtempSync(join(tmpdir(), "infra-rerun-"));
	const counter = join(dir, "count");
	const summary = join(dir, "summary.md");
	const suite = join(dir, "suite.sh");
	try {
		writeFileSync(counter, "0");
		writeFileSync(summary, "");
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
				encoding: "utf8",
				env: {
					...process.env,
					GITHUB_STEP_SUMMARY: summary,
					FROZEN_INSTALL_SECONDS: "9",
				},
			},
		);
		return {
			status: result.status,
			attempts: Number(readFileSync(counter, "utf8")),
			summary: readFileSync(summary, "utf8"),
			stdout: result.stdout,
		};
	} finally {
		rmSync(dir, { recursive: true });
	}
}

const infrastructureFailureTwice = runSuite(
	'echo "Feed test server did not start" >&2; exit 3',
);
const mixedFailure = runSuite(
	'if [ "$n" = 1 ]; then echo "AssertionError: wrong colour" >&2; echo "Feed test server did not start" >&2; exit 7; fi',
);

test("keeps an infrastructure failure when its rerun also fails", () => {
	expect(infrastructureFailureTwice).toMatchObject({ status: 3, attempts: 2 });
	expect(infrastructureFailureTwice.summary).toContain("failed again (exit 3)");
});

test("never reruns mixed infrastructure and assertion output", () => {
	expect(mixedFailure).toMatchObject({ status: 7, attempts: 1, summary: "" });
	expect(mixedFailure.stdout).not.toContain("::warning");
});
