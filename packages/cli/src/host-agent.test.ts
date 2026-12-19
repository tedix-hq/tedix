import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workToolCall } from "./hooks/decision-capture-calls";
import type { JsonObject } from "./hooks/hook-json";
import { HostAgent } from "./host-agent";
import { LeadDuty } from "./supervise-lead";
import { leadRunner } from "./supervise-lead-runner";
import { type CodexDriver } from "./supervise-drivers";
import { answerAction } from "./supervise-questions";

const SESSION = "01a11c83-81a9-7a32-9332-21edc1832f00";
const REQUEST = "99999999-9999-4999-8999-999999999999";
const PROJECT = "66666666-6666-4666-8666-666666666666";
const BINDING = {
	status: "bound",
	workspace: "fixture",
	mcpUrl: "https://fixture.example.invalid/mcp",
	projectId: PROJECT,
	contextSource: "default",
	decisionCapture: true,
};
const AUTH = {
	wouldUse: "stored-login",
	mcpUrl: BINDING.mcpUrl,
	storedLogin: { loginId: "U-fixture-user" },
};

const waitChanged = () => ({
	reason: "changed",
	cursor: { interactionId: REQUEST, version: 1, state: "open", draftId: null },
	changes: [
		{
			kind: "response",
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			type: "answer",
		},
	],
});

let config: string;
beforeEach(() => {
	config = mkdtempSync(join(tmpdir(), "tedix-supervise-"));
	mkdirSync(join(config, "decision-capture"), { recursive: true });
});
afterEach(() => rmSync(config, { recursive: true, force: true }));

const state = () => join(config, "decision-capture", `${SESSION}.json`);

interface Fake {
	queued: Array<[string, string]>;
	resumed: Array<[string, string]>;
	/** Whether the transcript shows the message, given whether it was withdrawn. */
	received: (withdrawn: boolean) => boolean;
	queueResult?: { id: string; offset: number };
	withdrawals: number;
	withdrawResult: boolean;
}

function supervisor(details: unknown[], fake: Partial<Fake> = {}) {
	const seen: Fake = {
		queued: [],
		resumed: [],
		received: () => true,
		withdrawals: 0,
		withdrawResult: true,
		queueResult: { id: "queue-item-1", offset: 0 },
		...fake,
	};
	const lines: string[] = [];
	let reads = 0;
	const drafted: Array<[string, JsonObject]> = [];
	const health: JsonObject[] = [];
	const codex: CodexDriver = {
		queue: async (thread, message) => {
			seen.queued.push([thread, message]);
			return seen.queueResult;
		},
		received: () => seen.received(seen.withdrawals > 0),
		withdraw: () => {
			seen.withdrawals++;
			return seen.withdrawResult;
		},
		resume: async (thread, message) => {
			seen.resumed.push([thread, message]);
			return true;
		},
	};
	let clock = Date.now();
	const runner = new HostAgent({
		env: { TEDIX_CONFIG_DIR: config },
		codex,
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
		log: (line) => lines.push(line),
		read: async (args) => {
			reads++;
			if (args.includes("runner-health-record")) {
				health.push(
					JSON.parse(args[args.indexOf("--input") + 1]!) as JsonObject,
				);
				return health.at(-1)!;
			}
			if (workToolCall(args)?.name === "wait_work_item") return waitChanged();
			if (
				workToolCall(args)?.name ===
				"list_undelivered_work_interaction_responses"
			)
				return { data: [], observedAt: new Date().toISOString() };
			if (args.some((arg) => arg.includes("get_work_interaction"))) {
				const next = details.shift();
				if (next === undefined) throw new Error("no detail");
				return structuredClone(next) as JsonObject;
			}
			if (args.some((arg) => arg.includes("record_reply_draft_delivery"))) {
				const { requestId, ...rest } = workToolCall(args)!.input;
				drafted.push([String(requestId), rest]);
				return { request: {}, response: {} };
			}
			if (args.includes("context")) return structuredClone(BINDING);
			if (args.includes("auth")) return structuredClone(AUTH);
			throw new Error(`unexpected read ${args.join(" ")}`);
		},
	});
	return {
		runner,
		seen,
		lines,
		drafted,
		health,
		reads: () => reads,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

test("answer delivery waits when a session needs a confirmed close", () => {
	const idle = { ageMs: 0, working: false };
	expect(
		answerAction({ ...idle, host: "claude-code", open: undefined }).kind,
	).toBe("wait");
	expect(answerAction({ ...idle, host: "claude-code", open: true }).kind).toBe(
		"wait",
	);
	expect(answerAction({ ...idle, host: "claude-code", open: false }).kind).toBe(
		"deliver",
	);
	expect(answerAction({ ...idle, host: "codex", open: undefined }).kind).toBe(
		"deliver",
	);
});

describe("existing-chat handoff delivery", () => {
	test("a confirmed handoff is not queued again after restart", async () => {
		const first = supervisor([]);
		expect(
			await first.runner.toCodex(
				SESSION,
				"accepted Work brief",
				config,
				undefined,
				"work-1",
			),
		).toBe("codex_queue");
		const restarted = supervisor([]);
		expect(
			await restarted.runner.toCodex(
				SESSION,
				"accepted Work brief",
				config,
				undefined,
				"work-1",
			),
		).toBe("codex_queue");
		expect(restarted.seen.queued).toEqual([]);
		expect(restarted.seen.resumed).toEqual([]);
		expect(
			await restarted.runner.toCodex(
				SESSION,
				"changed brief",
				config,
				undefined,
				"work-1",
			),
		).toBe("queue-pending");
	});
});

describe("Lead executor process", () => {
	const agentInfo = (authType = "external_agent") => ({
		nativeContext: {
			version: 1,
			surface: "mcp-gateway",
			appId: "fixture",
			appSlug: "fixture",
			organizationId: "fixture",
			actor: { authType },
			nativeTransportAvailable: true,
		},
	});
	const options = {
		enabled: true as const,
		intervalMinutes: 20,
		workspace: "fixture",
		organization: "org_fixture",
		cwd: "/tmp",
		playbook: "fixture",
		status: "fixture",
		executors: [],
	};
	test("refuses owner OAuth, unavailable identity and cloud launch before spawning", async () => {
		let spawned = false;
		for (const read of [
			async () => agentInfo("oauth"),
			async () => {
				throw new Error("session not started");
			},
		]) {
			await expect(
				leadRunner({}, read)(
					options,
					{ executor: "codex", session: SESSION },
					"pass",
					() => {
						spawned = true;
					},
				),
			).rejects.toThrow();
		}
		await expect(
			leadRunner({}, async () => agentInfo())(
				options,
				{ executor: "devin", session: SESSION },
				"pass",
				() => {
					spawned = true;
				},
			),
		).rejects.toThrow("Cloud Lead");
		expect(spawned).toBe(false);
	});
	test("probes and spawns with the Lead session instead of inherited owner or runner credentials", async () => {
		const bin = join(config, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "codex"),
			`#!${process.execPath}\nconsole.log(JSON.stringify({type:'thread.started',thread_id:'${SESSION}'}));\nconsole.log(JSON.stringify({session:process.env.TEDIX_AGENT_SESSION,agent:process.env.TEDIX_EXTERNAL_AGENT,bearer:process.env.TEDIX_MCP_BEARER_TOKEN,key:process.env.TEDIX_MCP_API_KEY}));`,
			{ mode: 0o700 },
		);
		const ok = await leadRunner(
			{
				PATH: bin,
				TEDIX_CONFIG_DIR: config,
				TEDIX_AGENT_SESSION: "codex:other",
				TEDIX_EXTERNAL_AGENT: "other",
				TEDIX_MCP_BEARER_TOKEN: "owner-token",
				TEDIX_MCP_API_KEY: "owner-key",
			},
			async (args, _timeout, _input, readOptions) => {
				expect(args.slice(0, 4)).toEqual([
					"--workspace",
					"fixture",
					"--organization",
					"org_fixture",
				]);
				expect(readOptions?.env).toMatchObject({
					TEDIX_AGENT_SESSION: `codex:${SESSION}`,
					TEDIX_EXTERNAL_AGENT: "true",
				});
				expect(readOptions?.env?.TEDIX_MCP_BEARER_TOKEN).toBeUndefined();
				return agentInfo();
			},
		)(options, { executor: "codex", session: SESSION }, "pass", () => {});
		expect(ok).toBe(true);
		const output = readFileSync(
			join(config, "supervisor", "lead", "codex.jsonl"),
			"utf8",
		)
			.trim()
			.split("\n");
		expect(JSON.parse(output[1]!)).toEqual({
			session: `codex:${SESSION}`,
			agent: "true",
		});
	});
	test("logs the malformed Lead configuration file and its parse error", async () => {
		writeFileSync(join(config, "supervisor-lead.json"), "{");
		const duty = new LeadDuty({
			env: { TEDIX_CONFIG_DIR: config },
			read: async () => {
				throw new Error("unexpected remote read");
			},
		});

		await duty.tick(true);

		expect(duty.failed).toBe(true);
		const log = readFileSync(join(config, "supervisor.log"), "utf8");
		expect(log).toContain(
			"Lead: duty failed: Invalid JSON in supervisor-lead.json: JSON Parse error",
		);
	});
	test("retries a failed health report off the pass until it succeeds", async () => {
		writeFileSync(
			join(config, "supervisor-lead.json"),
			JSON.stringify({
				...options,
				executors: [{ executor: "codex", session: SESSION }],
			}),
		);
		const lines: string[] = [];
		const delays: number[] = [];
		let reports = 0;
		let release = () => {};
		const backoff = new Promise<void>((resolve) => {
			release = resolve;
		});
		const duty = new LeadDuty({
			env: { TEDIX_CONFIG_DIR: config },
			log: (line) => lines.push(line),
			run: async () => true,
			sleep: (ms) => {
				delays.push(ms);
				return backoff;
			},
			read: async (args) => {
				if (!args.includes("runner-health-record"))
					throw new Error("unexpected");
				if (++reports === 1) throw new Error("gateway timeout");
				return {};
			},
		});
		await duty.tick(true);
		expect(reports).toBe(1);
		release();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reports).toBe(2);
		expect(delays).toHaveLength(1);
		expect(lines.some((line) => line.includes("health report retry 1/"))).toBe(
			true,
		);
		expect(lines.some((line) => line.includes("succeeded on retry 1"))).toBe(
			true,
		);
	});
});
