import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DETACHED,
	type DetachedOptions,
	reportInput,
} from "./agent-status-report";
import { runAgentStatus, type StatusDeps } from "./agent-status";
import { sessionName } from "./agent-status-session";
import type { JsonObject } from "./hook-json";

/** Checks for the opt-in turn-status reporter: consent, classification, silence and safe reporting. */
const SESSION = "11111111-1111-4111-8111-111111111111";

let base: string;
let spawned: Array<[string[], DetachedOptions]>;

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "tedix-status-"));
	spawned = [];
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function enable(config: JsonObject = {}): void {
	writeFileSync(
		join(base, "agent-status.json"),
		JSON.stringify({ enabled: true, profile: "connect", ...config }),
	);
}

async function fire(
	event: string,
	fields: JsonObject = {},
	env: NodeJS.ProcessEnv = {},
	stdin?: string,
	captureOwnsStop = false,
	extra: Partial<StatusDeps> = {},
): Promise<void> {
	await runAgentStatus({
		binding: () => ({}),
		sessionName: () => undefined,
		captureOwnsStop: () => captureOwnsStop,
		env: { TEDIX_CONFIG_DIR: base, ...env },
		stdin:
			stdin ??
			JSON.stringify({
				session_id: SESSION,
				cwd: "/work/repo",
				hook_event_name: event,
				...fields,
			}),
		cwd: process.cwd(),
		platform: "darwin",
		which: (name) => `/usr/bin/${name}`,
		spawn: (args, options) => spawned.push([args, options]),
		label: () => "repo · main",
		...extra,
	});
}

function state(harness = "claude-code"): JsonObject | undefined {
	const path = join(base, "agent-status", `${harness}-${SESSION}.json`);
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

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
			"detached spawn failed: ENOENT\n",
		);
	});

	test("the report uses the stored login, not an exported agent identity", async () => {
		enable();
		await fire(
			"Stop",
			{ last_assistant_message: "Shipped." },
			{
				CODEX_THREAD_ID: "thread",
				TEDIX_EXTERNAL_AGENT: "agent",
				TEDIX_AGENT_SESSION: "codex:thread",
				TEDIX_MCP_BEARER_TOKEN: "token",
				TEDIX_MCP_API_KEY: "key",
			},
		);
		const [args, options] = spawned.find(([a]) => a[0] === "tedix")!;
		// The host environment still labels the session.
		expect(JSON.parse(args.at(-1)!).harness).toBe("codex");
		expect(options).toMatchObject(DETACHED);
		expect(options.env).toEqual({
			TEDIX_CONFIG_DIR: base,
			CODEX_THREAD_ID: "thread",
		});
	});

	test("the remote command uses a safe JSON literal", async () => {
		enable();
		await fire("Stop", {
			last_assistant_message: 'Done: `"); evil(); ("`   café </script>',
		});
		const [args, options] = spawned.find(([a]) => a[0] === "tedix")!;
		expect(args.slice(0, 6)).toEqual([
			"tedix",
			"-w",
			"connect",
			"lane",
			"report",
			"--input",
		]);
		expect(args).toHaveLength(7);
		const literal = args[6]!;
		expect(/^[\x00-\x7f]*$/.test(literal)).toBe(true);
		const decoded = JSON.parse(literal);
		expect(new Set(Object.keys(decoded))).toEqual(
			new Set([
				"harness",
				"sessionKey",
				"state",
				"summary",
				"label",
				"observation",
			]),
		);
		expect(decoded.observation).toMatchObject({
			source: "hook",
			trigger: "Stop",
			outcome: "observed",
			reason: "reported",
			sessionKey: SESSION,
		});
		expect(JSON.stringify(decoded.observation)).not.toContain("evil");
		expect(decoded.sessionKey).toBe(SESSION);
		expect(decoded).not.toHaveProperty("cwd");
		expect(decoded.summary).toContain("café");
		expect(options.detached).toBe(true);
		expect(options.stdin).toBe("ignore");
		expect(() =>
			reportInput({
				harness: "claude-code",
				sessionKey: "bad key",
				state: "done",
			}),
		).toThrow();
	});
});
