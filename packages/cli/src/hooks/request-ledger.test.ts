import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "./hook-json";
import { runRequestLedger } from "./request-ledger";

const SESSION = "77777777-7777-4777-8777-777777777777";
const BINDING = {
	status: "bound",
	workspace: "fixture",
	mcpUrl: "https://fixture.example.invalid/mcp",
	projectId: "66666666-6666-4666-8666-666666666666",
	root: process.cwd(),
	origin: "https://github.com/example-org/widgets.git",
	decisionCapture: true,
};
const AUTH = {
	wouldUse: "stored-login",
	mcpUrl: BINDING.mcpUrl,
	storedLogin: { loginId: "U-fixture-user" },
};

let config: string;
beforeEach(() => {
	config = mkdtempSync(join(tmpdir(), "tedix-ledger-"));
});
afterEach(() => rmSync(config, { recursive: true, force: true }));

test("uploads the typed message, redacted, and empties the outbox", async () => {
	const uploads: JsonObject[][] = [];
	await runRequestLedger("prompt", {
		env: { TEDIX_CONFIG_DIR: config },
		stdin: JSON.stringify({
			session_id: SESSION,
			prompt: "Fix the login page and rotate token=supersecretvalue123 please",
		}),
		cwd: process.cwd(),
		now: () => new Date("2026-10-06T10:00:00Z"),
		write: () => {},
		read: async (args, _timeout, input) => {
			if (args.includes("context")) return BINDING;
			if (args.includes("auth")) return AUTH;
			if (args.at(-1) === "code" && input) {
				const call = /work\.record_agent_session_events\((\{.*\})\)/s.exec(
					input,
				);
				if (call?.[1]) {
					uploads.push(JSON.parse(call[1]).events);
					return {};
				}
			}
			throw new Error(`unexpected read ${args.join(" ")}`);
		},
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
	expect(
		readdirSync(join(config, "session-events", "fixture--default")),
	).toEqual([]);
});
