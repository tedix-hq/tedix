import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DetachedOptions, reportInput } from "./agent-status-report";
import { runAgentStatus } from "./agent-status";

const SESSION = "11111111-1111-4111-8111-111111111111";

let base: string;

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "tedix-status-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("tedix hooks status", () => {
	test("a missing detached command is logged without crashing the hook process", () => {
		const directory = join(base, "agent-status");
		mkdirSync(directory);
		const result = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`
					import { DETACHED, detachedSpawner } from "./agent-status-report";
					detachedSpawner(process.env)([process.argv[1]], DETACHED);
				`,
				join(base, "missing-command"),
			],
			{
				cwd: import.meta.dir,
				env: { ...process.env, TEDIX_CONFIG_DIR: base },
			},
		);

		expect(result.stderr.toString()).toBe("");
		expect(result.exitCode).toBe(0);
		expect(readFileSync(join(directory, "report.log"), "utf8")).toContain(
			"ENOENT",
		);
	});

	test("Stop sends a bounded JSON report without forwarding agent credentials", async () => {
		writeFileSync(
			join(base, "agent-status.json"),
			JSON.stringify({ enabled: true, profile: "connect" }),
		);
		const spawned: Array<[string[], DetachedOptions]> = [];
		await runAgentStatus({
			env: {
				TEDIX_CONFIG_DIR: base,
				CODEX_THREAD_ID: "thread",
				TEDIX_EXTERNAL_AGENT: "agent",
				TEDIX_AGENT_SESSION: "codex:thread",
				TEDIX_MCP_BEARER_TOKEN: "token",
				TEDIX_MCP_API_KEY: "key",
			},
			stdin: JSON.stringify({
				session_id: SESSION,
				cwd: "/work/repo",
				hook_event_name: "Stop",
				last_assistant_message: 'Done: `"); evil(); ("`   café </script>',
			}),
			cwd: base,
			binding: () => ({}),
			sessionName: () => undefined,
			captureOwnsStop: () => false,
			label: () => "repo · main",
			machineName: () => "Studio",
			spawn: (args, options) => spawned.push([args, options]),
		});
		const [args, options] = spawned.find(([a]) => a[0] === "tedix")!;
		expect(options).toMatchObject({ detached: true, stdin: "ignore" });
		expect(options.env).toEqual({
			TEDIX_CONFIG_DIR: base,
			CODEX_THREAD_ID: "thread",
		});
		expect(args).toEqual([
			"tedix",
			"-w",
			"connect",
			"lane",
			"report",
			"--input",
			expect.any(String),
		]);
		const literal = args[6]!;
		expect(/^[\x00-\x7f]*$/.test(literal)).toBe(true);
		const decoded = JSON.parse(literal);
		expect(decoded).toEqual({
			harness: "codex",
			sessionKey: "codex:thread",
			replacesSessionKey: SESSION,
			state: "done",
			summary: expect.stringContaining("café"),
			label: expect.any(String),
			machineName: "Studio",
			observation: expect.objectContaining({
				trigger: "Stop",
				sessionKey: "codex:thread",
			}),
		});
		expect(JSON.stringify(decoded.observation)).not.toContain("evil");
	});

	test.each([
		["a person's checkout", "/work/repo", {}, "Studio"],
		["a lane with its environment", "/work/repo", { TEDIX_LANE_ID: "l" }, null],
		["a T3 lane checkout", "dispatchers/d/runs/work-1/repo", {}, null],
	])("names the computer only outside lanes: %s", async (_, cwd, env, name) => {
		writeFileSync(
			join(base, "agent-status.json"),
			JSON.stringify({ enabled: true, profile: "connect" }),
		);
		const spawned: string[][] = [];
		await runAgentStatus({
			env: { TEDIX_CONFIG_DIR: base, TEDIX_HOOK_HOST: "opencode", ...env },
			stdin: JSON.stringify({
				session_id: "ses_abc",
				cwd: cwd.startsWith("/") ? cwd : join(base, cwd),
				hook_event_name: "UserPromptSubmit",
			}),
			cwd: base,
			binding: () => ({}),
			sessionName: () => undefined,
			label: () => "repo · main",
			machineName: () => "Studio",
			spawn: (args) => spawned.push(args),
		});
		const report = JSON.parse(spawned.find(([c]) => c === "tedix")![6]!);
		expect(report.machineName ?? null).toBe(name);
	});

	test("rejects a report with an invalid session key", () => {
		expect(() =>
			reportInput({
				harness: "claude-code",
				sessionKey: "bad key",
				state: "done",
			}),
		).toThrow();
	});
});
