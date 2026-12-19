import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "./hook-json";
import { runRequestLedger } from "./request-ledger";

const SESSION = "77777777-7777-4777-8777-777777777777";
const BINDING = {
	status: "bound",
	workspace: "fixture",
	org: "org_fixture",
	mcpUrl: "https://fixture.example.invalid/mcp",
	projectId: "66666666-6666-4666-8666-666666666666",
	root: process.cwd(),
	origin: "https://github.com/example-org/widgets.git",
	decisionCapture: true,
};
const AUTH = {
	wouldUse: "stored-login",
	workspace: "fixture",
	mcpUrl: BINDING.mcpUrl,
	storedLogin: { loginId: "U-fixture-user" },
};

let config: string;
beforeEach(() => {
	config = mkdtempSync(join(tmpdir(), "tedix-ledger-"));
});
afterEach(() => rmSync(config, { recursive: true, force: true }));

const outbox = () =>
	readdirSync(join(config, "session-events", "fixture--default"));

async function run(
	mode: "prompt" | "turn",
	event: JsonObject,
	{
		binding = BINDING,
		env = {},
		fail = false,
		authFail = false,
		poison,
	}: {
		binding?: JsonObject;
		env?: Record<string, string>;
		fail?: boolean;
		authFail?: boolean;
		poison?: string;
	} = {},
) {
	const uploads: JsonObject[][] = [];
	await runRequestLedger(mode, {
		env: { TEDIX_CONFIG_DIR: config, ...env },
		stdin: JSON.stringify({ session_id: SESSION, ...event }),
		cwd: process.cwd(),
		now: () => new Date("2026-10-06T10:00:00Z"),
		write: () => {},
		read: async (args, _timeout, input) => {
			if (args.includes("context")) return binding;
			if (args.includes("auth")) {
				if (authFail) throw new Error("auth status timed out");
				return AUTH;
			}
			if (args.at(-1) === "code" && input) {
				if (fail) throw new Error("offline");
				const prefix = "async () => await work.record_agent_session_events(";
				expect(input).toStartWith(prefix);
				const events = JSON.parse(input.slice(prefix.length, -1)).events;
				if (poison && JSON.stringify(events).includes(poison))
					throw new Error("BAD_REQUEST: Input validation failed");
				uploads.push(events);
				return { accepted: 1, duplicates: 0 };
			}
			throw new Error(`unexpected read ${args.join(" ")}`);
		},
	});
	return uploads;
}

describe("session event upload", () => {
	test("uploads the typed message, redacted, and empties the outbox", async () => {
		const uploads = await run("prompt", {
			prompt: "Fix the login page and rotate token=supersecretvalue123 please",
		});
		expect(uploads).toEqual([
			[
				{
					kind: "prompt",
					harness: "claude-code",
					sessionKey: SESSION,
					sourceAt: "2026-10-06T10:00:00Z",
					text: "Fix the login page and rotate token=[redacted] please",
					repository: "widgets",
				},
			],
		]);
		expect(outbox()).toEqual([]);
	});
});
