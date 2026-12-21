import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDecisionCapture } from "./decision-capture";
import { stateDir, writeState } from "./decision-capture-state";
import type { HookDeps } from "./hook-io";
import type { JsonObject } from "./hook-json";

const SESSION = "77777777-7777-4777-8777-777777777777";
const WORK = "55555555-5555-4555-8555-555555555555";
const BINDING = {
	status: "bound",
	workspace: "fixture",
	mcpUrl: "https://fixture.example.invalid/mcp",
	projectId: "66666666-6666-4666-8666-666666666666",
	workItemId: WORK,
	root: process.cwd(),
	decisionCapture: true,
};
let config: string;
beforeEach(() => {
	config = mkdtempSync(join(tmpdir(), "tedix-capture-"));
});
afterEach(() => rmSync(config, { recursive: true, force: true }));

const state = () => join(config, "decision-capture", `${SESSION}.json`);

async function captureStop(message: string, read: HookDeps["read"]) {
	const env = {
		TEDIX_CONFIG_DIR: config,
		TEDIX_EXTERNAL_AGENT: "agent",
		TEDIX_MCP_BEARER_TOKEN: "token",
	};
	const write = mock(() => {});
	const readsWithAgentCredentials: string[][] = [];
	await runDecisionCapture(
		"stop",
		{
			env,
			stdin: JSON.stringify({
				session_id: SESSION,
				last_assistant_message: message,
			}),
			cwd: process.cwd(),
			branch: () => "main",
			write,
			read: (args, timeout, stdin) => {
				if (env.TEDIX_EXTERNAL_AGENT || env.TEDIX_MCP_BEARER_TOKEN)
					readsWithAgentCredentials.push(args);
				return read(args, timeout, stdin);
			},
		},
		{
			status: {
				spawn: () => {},
				which: () => undefined,
				label: () => "fixture",
			},
		},
	);
	expect(write).not.toHaveBeenCalled();
	expect(readsWithAgentCredentials).toEqual([]);
}

test("a failed state rename leaves no temporary file", () => {
	const folder = stateDir({ TEDIX_CONFIG_DIR: config });
	mkdirSync(state());

	expect(() => writeState(state(), { pending: "token" })).toThrow();
	expect(readdirSync(folder)).toEqual([`${SESSION}.json`]);
});

test("capture sends redacted text to triage and the selected Work", async () => {
	const providerKey = `sk_live_${"x".repeat(24)}`;
	const googleKey = `AIza${"y".repeat(34)}-`;
	// Assembled at runtime so the repository secret scan does not flag the fixture.
	const credentialUrl = ["postgres", "://u:secretpw@h/db"].join("");
	const basicCredentials = Buffer.from("user:pass").toString("base64");
	const message = [
		"Set TEDIX_API_KEY=abcd1234secret and Bearer abcdefghijklmnopqrstuvwxyz",
		`${providerKey} ${googleKey}`,
		`Authorization: Basic ${basicCredentials}`,
		credentialUrl,
		'{"password": "hunter22", "api_key": "abcdef123"}',
	].join("\n");
	let triage: string | undefined;
	let created: JsonObject | undefined;
	await captureStop(message, async (args, _timeout, stdin) => {
		if (args.includes("setup")) return BINDING;
		if (args.includes("auth"))
			return {
				wouldUse: "stored-login",
				mcpUrl: BINDING.mcpUrl,
				storedLogin: { loginId: "U-fixture-user" },
			};
		if (args.includes("code")) {
			triage = stdin;
			return {
				status: "ok",
				urgency: "now",
				labels: {},
				urgentLabels: [],
				model: "fixture",
				policyVersion: 1,
			};
		}
		if (args.includes("interaction-create")) {
			const file = args[args.indexOf("--input") + 1]!;
			created = JSON.parse(readFileSync(file.slice(1), "utf8"));
			return { id: "99999999-9999-4999-8999-999999999999", version: 1 };
		}
		throw new Error(`Unexpected read: ${args.join(" ")}`);
	});
	expect(created).toMatchObject({
		workItemId: WORK,
		requestedFrom: { type: "user", id: "U-fixture-user" },
	});
	expect(created).not.toHaveProperty("projectId");
	expect(triage).toContain("h/db");
	expect(created?.prompt).toContain("h/db");
	const outbound = `${triage}\n${JSON.stringify(created)}`;
	for (const secret of [
		"abcd1234secret",
		"abcdefghijklmnopqrstuvwxyz",
		providerKey,
		googleKey,
		basicCredentials,
		"secretpw",
		"hunter22",
		"abcdef123",
	])
		expect(outbound).not.toContain(secret);
});

test.each([
	{ ...BINDING, decisionCapture: false },
	{ ...BINDING, status: "unbound" },
])(
	"capture stops at the local binding: $status, opt-in $decisionCapture",
	async (binding) => {
		const read = mock(async (_args: string[]) => binding);
		await captureStop("done", read);
		expect(read.mock.calls.map(([args]) => args[0])).toEqual(["setup"]);
		expect(existsSync(state())).toBe(false);
	},
);
