import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { cachedExecutorPreflight } from "./lane-executor-preflight";

let directory: string | undefined;
const originalPath = process.env.PATH;

afterEach(() => {
	if (originalPath === undefined) delete process.env.PATH;
	else process.env.PATH = originalPath;
	if (directory) rmSync(directory, { recursive: true, force: true });
	directory = undefined;
});

function fixture(command: string, script: string) {
	const cwd = mkdtempSync(join(tmpdir(), "tedix-preflight-test-"));
	directory = cwd;
	process.env.PATH = [cwd, originalPath].filter(Boolean).join(delimiter);
	writeFileSync(join(cwd, command), `#!/bin/sh\n${script}`, { mode: 0o700 });
	const failures: string[] = [];
	const invalidReports: { stdout: string; stderr: string }[] = [];
	const preflight = cachedExecutorPreflight(
		cwd,
		(_executor, reason) => failures.push(reason),
		undefined,
		(output) => invalidReports.push(output),
	);
	return {
		preflight,
		failures,
		invalidReports,
		calls: () => readFileSync(join(cwd, "calls"), "utf8").trim().split("\n"),
	};
}

test.each([true, false])(
	"Codex retries an invalid Doctor report (recovers: %s)",
	async (recovers) => {
		const { preflight, failures, invalidReports, calls } = fixture(
			"codex",
			`
if [ -f calls ] && [ "${recovers}" = true ]; then
    echo doctor >> calls
    printf '%s\\n' '{"checks":[],"overallStatus":"ok"}'
else
    echo doctor >> calls
    printf '  {"checks":\\n'
    printf 'Doctor diagnostic\\n' >&2
fi
`,
		);
		const reason = recovers
			? undefined
			: "Codex Doctor did not return a valid network report";
		expect(await Promise.all([preflight("codex"), preflight("codex")])).toEqual(
			[reason, reason],
		);
		expect(await preflight("codex")).toBe(reason);
		expect(calls()).toEqual(["doctor", "doctor"]);
		const raw = { stdout: '  {"checks":\n', stderr: "Doctor diagnostic\n" };
		expect(invalidReports).toEqual(recovers ? [raw] : [raw, raw]);
		expect(failures).toEqual(reason ? [reason] : []);
	},
);

test("Claude retries slow init with a longer deadline before reporting failure", async () => {
	const { preflight, failures, calls } = fixture(
		"claude",
		`
if [ "$1" = auth ]; then
    printf '%s\\n' '{"loggedIn":true}'
elif [ -f calls ]; then
    echo init >> calls
    printf '%s\\n' '{"type":"system","subtype":"init","mcp_servers":[]}'
else
    echo init >> calls
    exec /bin/sleep 30
fi
`,
	);
	const schedule = globalThis.setTimeout;
	const deadlines: number[] = [];
	const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
		...args: Parameters<typeof setTimeout>
	) => {
		const ms = args[1] ?? 0;
		if (ms >= 35_000) deadlines.push(ms);
		if (ms === 35_000) args[1] = 1_000;
		return schedule(...args);
	}) as typeof setTimeout);
	try {
		expect(await preflight("claude-code")).toBeUndefined();
		expect(calls()).toEqual(["init", "init"]);
		expect(deadlines).toEqual([35_000, 90_000]);
		expect(failures).toEqual([]);
	} finally {
		timers.mockRestore();
	}
});
