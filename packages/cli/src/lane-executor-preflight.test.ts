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
		callCount: () =>
			readFileSync(join(cwd, "calls"), "utf8").trim().split("\n").length,
	};
}

test.each([true, false])(
	"Codex retries an invalid Doctor report (recovers: %s)",
	async (recovers) => {
		const { preflight, failures, invalidReports, callCount } = fixture(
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
		const [reason, concurrent] = await Promise.all([
			preflight("codex"),
			preflight("codex"),
		]);
		if (recovers) expect(reason).toBeUndefined();
		else expect(reason).toMatch(/\S/);
		expect(concurrent).toBe(reason);
		expect(await preflight("codex")).toBe(reason);
		expect(callCount()).toBe(2);
		const raw = { stdout: '  {"checks":\n', stderr: "Doctor diagnostic\n" };
		expect(invalidReports).toEqual(recovers ? [raw] : [raw, raw]);
		expect(failures).toEqual(reason ? [reason] : []);
	},
);

test("Claude retries slow init with a longer deadline before reporting failure", async () => {
	const { preflight, failures } = fixture(
		"claude",
		`
if [ "$1" = auth ]; then
    printf '%s\\n' '{"loggedIn":true}'
elif [ -f started ]; then
    printf '%s\\n' '{"type":"system","subtype":"init","mcp_servers":[]}'
else
    touch started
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
		// Only shorten probe deadlines, not the child's shutdown grace period.
		if (ms > 5_000) {
			deadlines.push(ms);
			if (deadlines.length === 1) args[1] = 1_000;
		}
		return schedule(...args);
	}) as typeof setTimeout);
	try {
		expect(await preflight("claude-code")).toBeUndefined();
		expect(deadlines[1]).toBeGreaterThan(deadlines[0]!);
		expect(failures).toEqual([]);
	} finally {
		timers.mockRestore();
	}
});
