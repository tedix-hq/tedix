import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { DETACHED } from "./agent-status-report";
import { runDecisionCapture } from "./decision-capture";
import { workToolCall } from "./decision-capture-calls";
import { redact } from "./decision-capture-redact";
import { stateDir, writeState } from "./decision-capture-state";
import type { JsonObject } from "./hook-json";

/** Checks for opt-in decision capture: pairing, redaction, opt-in and fail-silent behaviour. */
const SESSION = "77777777-7777-4777-8777-777777777777";
const PROJECT = "66666666-6666-4666-8666-666666666666";
const WORK = "55555555-5555-4555-8555-555555555555";
const REQUEST = "99999999-9999-4999-8999-999999999999";
const BINDING = {
	status: "bound",
	workspace: "fixture",
	org: "org_fixture",
	mcpUrl: "https://fixture.example.invalid/mcp",
	projectId: PROJECT,
	root: process.cwd(),
	decisionCapture: true,
};
const AUTH = {
	wouldUse: "stored-login",
	workspace: "fixture",
	mcpUrl: BINDING.mcpUrl,
	storedLogin: { loginId: "U-fixture-user" },
};
const CREATED = { id: REQUEST, version: 1 };
const TRIAGE_CALLABLE = "tedis.triage_agent_turn";
const LABEL_CALLABLE = "tedis.label_agent_reply";
const REQUEST_DRAFT_CALLABLE = "tedis.request_agent_reply_draft";
const DETAIL_CALLABLE = "work.get_work_interaction";
let config: string;
let payloads: Array<[string[], JsonObject]>;
let gatewayCalls: Array<[string, JsonObject, string[]]>;
let spawned: string[][];
let acks: JsonObject[];

type Gateway = Record<string, (input: JsonObject) => unknown>;

beforeEach(() => {
	config = mkdtempSync(join(tmpdir(), "tedix-capture-"));
	payloads = [];
	gatewayCalls = [];
	spawned = [];
	acks = [];
});
afterEach(() => rmSync(config, { recursive: true, force: true }));

async function runHook(
	mode: "stop" | "reply",
	event: JsonObject,
	reads: unknown[],
	{
		env = {},
		duringCreate,
		failRespond = false,
		stdin,
		gateway = { [TRIAGE_CALLABLE]: () => TRIAGE_OK },
		timeoutMs,
		codexTranscript = async () => "/fixture/stored-thread.jsonl",
	}: {
		env?: Record<string, string>;
		duringCreate?: () => void;
		failRespond?: boolean;
		stdin?: string;
		/** Code Mode callables; a missing one fails like an undeployed tool. */
		gateway?: Gateway;
		timeoutMs?: number;
		codexTranscript?: (
			session: string,
			env: NodeJS.ProcessEnv,
		) => Promise<string | undefined>;
	} = {},
): Promise<string[][]> {
	const calls: string[][] = [];
	const environment: NodeJS.ProcessEnv = {
		TEDIX_CONFIG_DIR: config,
		TEDIX_EXTERNAL_AGENT: "agent",
		TEDIX_MCP_BEARER_TOKEN: "token",
		...env,
	};
	await runDecisionCapture(
		mode,
		{
			env: environment,
			stdin: stdin ?? JSON.stringify({ session_id: SESSION, ...event }),
			cwd: process.cwd(),
			write: () => {
				throw new Error("capture never writes to stdout");
			},
			branch: () => "main",
			read: async (args, _timeout, stdinInput) => {
				calls.push(args);
				// Interactions are addressed to the signed-in user, never an agent identity.
				expect(environment.TEDIX_EXTERNAL_AGENT).toBeUndefined();
				expect(environment.TEDIX_MCP_BEARER_TOKEN).toBeUndefined();
				const tool = workToolCall(args);
				if (tool?.name === "get_work_interaction") {
					expect(stdinInput).toBeUndefined();
					expect(tool.input).toEqual({ requestId: REQUEST, responseLimit: 5 });
					const handler = gateway[DETAIL_CALLABLE];
					if (!handler) throw new Error("Unknown native tool");
					gatewayCalls.push([DETAIL_CALLABLE, tool.input, args]);
					return structuredClone(await handler(tool.input)) as JsonObject;
				}
				const codeAgent =
					typeof stdinInput === "string" &&
					/^async \(\) => await (tedis\.[a-z_]+)\(([\s\S]*)\)$/.exec(
						stdinInput,
					);
				if (codeAgent && args.at(-1) === "code") {
					const callable = codeAgent[1]!;
					expect(_timeout).toBe(
						timeoutMs ??
							(callable === "tedis.triage_agent_turn" ||
							callable === "tedis.request_agent_reply_draft"
								? 6000
								: 3000),
					);
					const input = JSON.parse(codeAgent[2]!);
					gatewayCalls.push([callable, input, args]);
					const handler =
						gateway[callable] ??
						(callable === TRIAGE_CALLABLE ? () => TRIAGE_OK : undefined);
					if (!handler) throw new Error("Unknown agent tool");
					return structuredClone(await handler(input)) as JsonObject;
				}
				const nativeAgentVerbs: Record<string, string> = {
					"agent-turn-triage": TRIAGE_CALLABLE,
					"agent-reply-label": LABEL_CALLABLE,
					"agent-reply-draft-request": REQUEST_DRAFT_CALLABLE,
				};
				const agentVerb = args.find((arg) => nativeAgentVerbs[arg]);
				if (agentVerb) {
					expect(_timeout).toBe(
						timeoutMs ?? (agentVerb === "agent-turn-triage" ? 4000 : 3000),
					);
					expect(stdinInput).toBeUndefined();
					const fileArg = args[args.indexOf("--input") + 1]!;
					expect(fileArg.startsWith("@")).toBe(true);
					const input = JSON.parse(readFileSync(fileArg.slice(1), "utf8"));
					const callable = nativeAgentVerbs[agentVerb]!;
					gatewayCalls.push([callable, input, args]);
					const handler = gateway[callable];
					if (!handler) throw new Error("Unknown native agent tool");
					return structuredClone(await handler(input)) as JsonObject;
				}
				if (tool?.name === "ack_work_interaction_delivery") {
					acks.push(tool.input);
					return { data: [] };
				}
				if (
					typeof stdinInput === "string" &&
					stdinInput.startsWith("async () => await work.add_work_item_comment(")
				) {
					const input = JSON.parse(
						stdinInput.slice(
							"async () => await work.add_work_item_comment(".length,
							-1,
						),
					);
					gatewayCalls.push(["work.add_work_item_comment", input, args]);
					return { id: "comment" };
				}
				if (args.includes("code"))
					throw new Error("Unexpected Code Mode wrapper");
				if (failRespond && args.includes("interaction-respond"))
					throw new Error("offline");
				const input = args.indexOf("--input");
				if (input >= 0)
					payloads.push([
						args,
						JSON.parse(readFileSync(args[input + 1]!.slice(1), "utf8")),
					]);
				if (duringCreate && args.includes("interaction-create")) duringCreate();
				if (!reads.length) throw new Error("unexpected read");
				return structuredClone(reads.shift()) as JsonObject;
			},
		},
		{
			status: {
				platform: "darwin",
				which: (name) => `/usr/bin/${name}`,
				spawn: (args, options) => {
					expect(options).toMatchObject(DETACHED);
					// The board report uses the stored login; labels kept the host env.
					if (args[0] === "tedix") {
						expect(options.env?.TEDIX_EXTERNAL_AGENT).toBeUndefined();
						expect(options.env?.TEDIX_CONFIG_DIR).toBe(config);
					}
					spawned.push(args);
				},
				label: () => "repo · main",
			},
			...(timeoutMs
				? {
						triageTimeoutMs: timeoutMs,
						labelTimeoutMs: timeoutMs,
						draftTimeoutMs: timeoutMs,
						detailTimeoutMs: timeoutMs,
					}
				: {}),
			codexTranscript,
		},
	);
	return calls;
}
const TRIAGE_OK = {
	status: "ok",
	urgency: "now",
	labels: { blocker_or_failure: 0.91, risky_action: 0.12 },
	urgentLabels: ["blocker_or_failure"],
	model: "clef-fixture",
	policyVersion: 3,
	latencyMs: 42,
};

const state = () => join(config, "decision-capture", `${SESSION}.json`);

test("a failed state rename leaves no temporary file", () => {
	const folder = stateDir({ TEDIX_CONFIG_DIR: config });
	mkdirSync(state());

	expect(() => writeState(state(), { pending: "token" })).toThrow(/rename/);
	expect(readdirSync(folder)).toEqual([`${SESSION}.json`]);
});

describe("tedix hooks capture-stop / capture-reply", () => {
	test("redacts secrets in replies with JSON-quoted keys", () => {
		const [reply] = redact(
			'{"password": "hunter22", "api_key": "abcdef123"}',
			6000,
		);

		expect(reply).not.toContain("hunter22");
		expect(reply).not.toContain("abcdef123");
	});

	test("selected Work is the context and secrets are redacted", async () => {
		const providerKey = `sk_live_${"x".repeat(24)}`;
		const googleKey = `AIza${"y".repeat(34)}-`;
		// Assembled at runtime so the repository secret scan does not flag the fixture.
		const credentialUrl = ["postgres", "://u:secretpw@h/db"].join("");
		const basicCredentials = Buffer.from("user:pass").toString("base64");
		await runHook(
			"stop",
			{
				last_assistant_message: `Set TEDIX_API_KEY=abcd1234secret and Bearer abcdefghijklmnopqrstuvwxyz\n${providerKey} ${googleKey}\nAuthorization: Basic ${basicCredentials}\n${credentialUrl}`,
			},
			[{ ...BINDING, workItemId: WORK }, AUTH, CREATED],
		);
		const created = payloads[0]![1];
		expect(created.workItemId).toBe(WORK);
		expect(created).not.toHaveProperty("projectId");
		const captured = JSON.stringify(created);
		for (const secret of [
			"abcd1234secret",
			"abcdefghijklmnopqrstuvwxyz",
			providerKey,
			googleKey,
			basicCredentials,
			"secretpw",
		])
			expect(captured).not.toContain(secret);
		expect(captured).toContain("://[redacted]@h/db");
	});

	test("without opt-in nothing is sent or stored", async () => {
		const calls = await runHook("stop", { last_assistant_message: "done" }, [
			{ ...BINDING, decisionCapture: false },
		]);
		expect(calls).toHaveLength(1);
		expect(payloads).toEqual([]);
		expect(existsSync(state())).toBe(false);
		await runHook("stop", { last_assistant_message: "done" }, [
			{ status: "unbound" },
		]);
		expect(payloads).toEqual([]);
	});
});
