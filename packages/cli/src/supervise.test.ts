import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	utimesSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoDraftMessage, runAwaitInput } from "./hooks/await-input";
import { answerDeliveryPath, claimHookAnswers } from "./hooks/answer-delivery";
import { beginFileLock } from "./local-file-lock";
import {
	autoDeliveryPath,
	draftStatusPath,
	peek,
	questionPath,
	workToolCall,
} from "./hooks/decision-capture";
import type { JsonObject } from "./hooks/hook-io";
import { CODEX_IDLE_MS, Supervisor } from "./supervise";
import { readDutyStatuses } from "./supervise-duty-status";
import {
	LeadDuty,
	leadCommand,
	leadRunner,
	type LeadRun,
} from "./supervise-lead";
import {
	claudeDriver,
	type ClaudeDriver,
	type CodexDriver,
	codexDriver,
	codexMessageReceived,
	headlessLeadDriver,
	privacyProtected,
	protectedResumeReason,
} from "./supervise-drivers";
import {
	launchAgentPlist,
	loadLaunchAgent,
	systemLaunchctl,
} from "./supervise-launch-agent";
import { answerAction, OPEN_SESSION_GRACE_MS } from "./supervise-questions";
import { writeDispatcherHealthSource } from "./dispatcher-health";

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
const DRAFT = {
	id: "abababab-abab-4bab-8bab-abababababab",
	body: "Yes, rerun the failing test.",
	rationale: "Fixture rationale",
	delivery: "auto",
	drafterId: "33333333-3333-4333-8333-333333333333",
	drafterName: "Builder",
	createdAt: "2026-10-06T00:00:00Z",
	turnType: "continue",
};
const interaction = (latestDraft: unknown, effectiveState = "open") => ({
	request: {
		id: REQUEST,
		orgId: "11111111-1111-4111-8111-111111111111",
		workItemId: null,
		caseId: null,
		projectId: PROJECT,
		kind: "question",
		subject: "Fixture decision",
		prompt: "Fixture question",
		requestedFromType: "user",
		requestedFromId: "U-fixture-user",
		creatorType: "user",
		creatorId: "U-fixture-user",
		creatorSessionId: null,
		state: "open",
		requestedAt: "2026-10-06T00:00:00Z",
		dueAt: null,
		expiresAt: null,
		resolvedAt: null,
		version: 2,
		metadata: {},
	},
	canRespond: true,
	canCancel: false,
	effectiveState,
	latestDraft,
	responses: { data: [], nextCursor: null, hasMore: false },
});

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

/** What capture-stop leaves for a waiting question with a queued draft, aged. */
function waiting(host: "codex" | "claude-code", ageMs: number): void {
	writeFileSync(
		state(),
		JSON.stringify({ requestId: REQUEST, version: 1, token: "t1", host }),
	);
	writeFileSync(
		questionPath(state()),
		JSON.stringify({ requestId: REQUEST, token: "t1", host }),
	);
	writeFileSync(
		draftStatusPath(state()),
		JSON.stringify({ requestId: REQUEST, status: "queued" }),
	);
	const at = (Date.now() - ageMs) / 1000;
	utimesSync(questionPath(state()), at, at);
}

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
	const runner = new Supervisor({
		env: { TEDIX_CONFIG_DIR: config },
		codex,
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
		log: (line) => lines.push(line),
		read: async (args) => {
			reads++;
			if (args.includes("dispatcher-health-record")) {
				health.push(
					JSON.parse(args[args.indexOf("--input") + 1]!) as JsonObject,
				);
				return health.at(-1)!;
			}
			if (workToolCall(args)?.name === "wait_work_items") return waitChanged();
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

describe("dispatcher health publication", () => {
	test("reports each local lane at most once per two-minute interval", async () => {
		const directory = join(config, "dispatchers", "fixture-lane");
		mkdirSync(directory, { recursive: true });
		writeDispatcherHealthSource(
			directory,
			{
				scope: ["--workspace", "fixture", "--organization", "org_fixture"],
				executor: "opencode",
			},
			process.pid,
		);
		const run = supervisor([]);
		await run.runner.tick(true);
		await run.runner.tick(true);
		expect(run.health).toHaveLength(1);
		expect(run.health[0]).toMatchObject({
			executor: "opencode",
			lane: "fixture-lane",
			running: true,
		});
		run.advance(2 * 60 * 1000);
		await run.runner.tick(true);
		expect(run.health).toHaveLength(2);
	});

	function lanes(...names: string[]) {
		for (const name of names) {
			const directory = join(config, "dispatchers", name);
			mkdirSync(directory, { recursive: true });
			writeDispatcherHealthSource(
				directory,
				{
					scope: ["--workspace", "fixture", "--organization", "org_fixture"],
					executor: name,
				},
				process.pid,
			);
		}
	}

	function reporter(read: (executor: string, timeoutMs: number) => unknown) {
		const lines: string[] = [];
		let clock = 0;
		const runner = new Supervisor({
			env: { TEDIX_CONFIG_DIR: config },
			codex: {} as CodexDriver,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
			},
			log: (line) => lines.push(line),
			read: async (args, timeoutMs) => {
				const report = JSON.parse(args[args.indexOf("--input") + 1]!);
				await read(report.executor, timeoutMs);
				return {};
			},
		});
		return {
			runner,
			lines,
			advance: (ms: number) => {
				clock += ms;
			},
		};
	}

	test("sends one report at a time without holding up the pass", async () => {
		lanes("alpha", "beta", "gamma");
		let active = 0;
		let peak = 0;
		const order: string[] = [];
		const releases: Array<() => void> = [];
		const run = reporter(async (executor) => {
			order.push(executor);
			peak = Math.max(peak, ++active);
			await new Promise<void>((done) => releases.push(done));
			active--;
		});
		await run.runner.tick();
		expect(order).toEqual(["alpha"]);
		run.advance(2 * 60 * 1000);
		await run.runner.tick();
		expect(order).toEqual(["alpha"]);
		const done = run.runner.tick(true);
		for (let sent = 0; sent < 3; sent++) {
			while (releases.length <= sent) await Bun.sleep(1);
			releases[sent]!();
		}
		await done;
		expect(order).toEqual(["alpha", "beta", "gamma"]);
		expect(peak).toBe(1);
		expect(run.lines).toEqual([]);
	});

	test("retries a timed-out report with a longer limit", async () => {
		lanes("alpha");
		const timeouts: number[] = [];
		const run = reporter((_executor, timeoutMs) => {
			timeouts.push(timeoutMs);
			if (timeouts.length === 1)
				throw new Error("Tedix CLI read deadline elapsed");
		});
		await run.runner.tick(true);
		expect(timeouts[0]).toBe(15_000);
		expect(timeouts[1]).toBeGreaterThan(15_000);
		expect(timeouts).toHaveLength(2);
		expect(run.lines).toEqual([]);
	});

	test("beats once per organization as the supervisor lane, one at a time", async () => {
		lanes("alpha", "beta");
		const sent: string[] = [];
		const run = reporter((executor) => {
			sent.push(executor);
		});
		await Promise.all([run.runner.beat(), run.runner.beat()]);
		expect(sent).toEqual(["supervisor"]);
		expect(run.lines).toEqual([]);
	});

	test("logs the elapsed time of a failed report and sends the rest", async () => {
		lanes("alpha", "beta");
		const sent: string[] = [];
		const run = reporter((executor) => {
			sent.push(executor);
			if (executor === "alpha") {
				run.advance(15_000);
				throw new Error("Tedix CLI read deadline elapsed");
			}
		});
		await run.runner.tick(true);
		expect(sent.at(-1)).toBe("beta");
		expect(run.lines).toHaveLength(1);
		expect(run.lines[0]).toMatch(
			/^dispatcher alpha health report failed after \d{5} ms and [2-4] attempts: Tedix CLI read deadline elapsed$/,
		);
	});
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

	test("an uncertain handoff keeps the original queue across restart", async () => {
		const first = supervisor([], {
			received: () => false,
			withdrawResult: false,
		});
		expect(
			await first.runner.toCodex(
				SESSION,
				"accepted Work brief",
				config,
				undefined,
				"work-1",
			),
		).toBe("queue-pending");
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
	});

	test("parallel delivery cannot enqueue into a chat already being dispatched", async () => {
		let release!: () => void;
		const waiting = new Promise<void>((done) => {
			release = done;
		});
		let queues = 0;
		const runner = new Supervisor({
			env: { TEDIX_CONFIG_DIR: config },
			read: async () => ({}),
			codex: {
				queue: async () => {
					queues++;
					await waiting;
					return { id: "q", offset: 0 };
				},
				received: () => true,
				withdraw: () => true,
				resume: async () => true,
			},
		});
		const first = runner.toCodex(SESSION, "handoff", config);
		expect(await runner.toCodex(SESSION, "reply", config)).toBe(
			"queue-pending",
		);
		release();
		expect(await first).toBe("codex_queue");
		expect(queues).toBe(1);
	});
});

describe("tedix supervise", () => {
	test("queues a late auto draft for an open Codex session and records it", async () => {
		waiting("codex", CODEX_IDLE_MS + 1000);
		const { runner, seen, lines, drafted } = supervisor([interaction(DRAFT)]);
		expect(await runner.tick()).toBe(1);
		expect(seen.queued).toEqual([
			[SESSION, autoDraftMessage({ ...DRAFT, complete: true } as never)],
		]);
		expect(drafted).toEqual([
			[REQUEST, { draftId: DRAFT.id, via: "codex_queue" }],
		]);
		expect(seen.resumed).toEqual([]);
		expect(seen.withdrawals).toBe(0);
		expect(runner.lastPass).toEqual({ checked: 1, failed: 0 });
		expect(peek(autoDeliveryPath(state()))).toEqual({
			requestId: REQUEST,
			draftId: DRAFT.id,
			count: 1,
		});
		expect(lines.join("\n")).toContain("to the open session");
		// Delivered once: the next pass reads nothing.
		const again = supervisor([interaction(DRAFT)]);
		expect(await again.runner.tick()).toBe(0);
		expect(again.reads()).toBe(0);
	});

	test("withdraws an unclaimed queued copy and resumes headless instead", async () => {
		waiting("codex", CODEX_IDLE_MS + 1000);
		const { runner, seen } = supervisor([interaction(DRAFT)], {
			received: () => false,
		});
		expect(await runner.tick()).toBe(1);
		expect(seen.queued).toHaveLength(1);
		expect(seen.withdrawals).toBe(1);
		expect(seen.resumed).toEqual([[SESSION, seen.queued[0]![1]]]);
	});

	test("a queued copy taken while withdrawing is not resumed again", async () => {
		waiting("codex", CODEX_IDLE_MS + 1000);
		const { runner, seen } = supervisor([interaction(DRAFT)], {
			received: (withdrawn) => withdrawn,
		});
		expect(await runner.tick()).toBe(1);
		expect(seen.resumed).toEqual([]);
	});

	test("retains an uncertain queue without starting another turn", async () => {
		waiting("codex", CODEX_IDLE_MS + 1000);
		const { runner, seen, drafted, lines } = supervisor([interaction(DRAFT)], {
			received: () => false,
			withdrawResult: false,
		});
		expect(await runner.tick()).toBe(0);
		expect(seen.queued).toHaveLength(1);
		expect(seen.resumed).toEqual([]);
		expect(drafted).toEqual([]);
		expect(lines.join("\n")).toContain("not confirmed");
		expect(readdirSync(join(config, "supervisor", "codex-queue"))).toHaveLength(
			1,
		);
	});

	test("leaves a Codex question alone while await-draft may still deliver", async () => {
		waiting("codex", CODEX_IDLE_MS - 60_000);
		const { runner, seen, reads } = supervisor([interaction(DRAFT)]);
		expect(await runner.tick()).toBe(0);
		expect(reads()).toBe(0);
		expect(seen.queued).toEqual([]);
	});

	test("never sends a review draft, a closed question, or past the cap", async () => {
		waiting("codex", CODEX_IDLE_MS + 1000);
		let run = supervisor([interaction({ ...DRAFT, delivery: "review" })]);
		expect(await run.runner.tick()).toBe(0);
		run = supervisor([interaction(DRAFT, "resolved")]);
		expect(await run.runner.tick()).toBe(0);
		writeFileSync(
			autoDeliveryPath(state()),
			JSON.stringify({
				requestId: "88888888-8888-4888-8888-888888888888",
				draftId: DRAFT.id,
				count: 3,
			}),
		);
		run = supervisor([interaction(DRAFT)]);
		expect(await run.runner.tick()).toBe(0);
		expect(run.seen.queued).toEqual([]);
	});

	test("skips a question a typed reply already claimed", async () => {
		waiting("codex", CODEX_IDLE_MS + 1000);
		writeFileSync(state(), JSON.stringify({ requestId: REQUEST, token: "t2" }));
		const { runner, reads } = supervisor([interaction(DRAFT)]);
		expect(await runner.tick()).toBe(0);
		expect(reads()).toBe(0);
	});

	test("a failed codex queue records nothing", async () => {
		waiting("codex", CODEX_IDLE_MS + 1000);
		const { runner, lines } = supervisor([interaction(DRAFT)], {
			queueResult: undefined,
		});
		expect(await runner.tick()).toBe(0);
		expect(existsSync(autoDeliveryPath(state()))).toBe(false);
		expect(lines.join("\n")).toContain("codex queue failed");
	});

	test("only logs a late Claude Code auto draft, once", async () => {
		waiting("claude-code", 4 * 60 * 60 * 1000 + 1000);
		const { runner, seen, lines } = supervisor([
			interaction(DRAFT),
			interaction(DRAFT),
		]);
		expect(await runner.tick()).toBe(0);
		expect(await runner.tick()).toBe(0);
		expect(seen.queued).toEqual([]);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("not delivered");
		expect(existsSync(autoDeliveryPath(state()))).toBe(false);
	});

	describe("undelivered OS answers", () => {
		const CLAUDE = "11111111-1111-4111-8111-111111111111";
		const CODEX = "22222222-2222-4222-8222-222222222222";
		const WORK = "44444444-4444-4444-8444-444444444444";
		const answer = (
			session: string,
			host: string,
			ageMs: number,
			responseId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		) => ({
			responseId,
			requestId: REQUEST,
			subject: `tedix · ${host} waiting: Ship it?`,
			body: "Yes, ship it.",
			respondedAt: new Date(Date.now() - ageMs).toISOString(),
			sessionId: session,
			host,
			workItemId: null,
			projectId: PROJECT,
		});
		/** What capture-stop leaves for each session: host and directory. */
		function sessions(...entries: Array<[string, string]>): void {
			for (const [session, host] of entries) {
				writeFileSync(
					join(config, "decision-capture", `${session.toLowerCase()}.json`),
					JSON.stringify({ requestId: REQUEST, token: "t1", host }),
				);
				writeFileSync(
					join(
						config,
						"decision-capture",
						`${session.toLowerCase()}.session.json`,
					),
					JSON.stringify({ host, cwd: config, nativeSession: session }),
				);
			}
		}

		function drain(
			answers: unknown[],
			{
				open = false,
				started = true,
				received = true,
				withdrawn = true,
				undeliveredError,
				ackError = false,
				bound = true,
				home,
			}: {
				open?: boolean | undefined;
				started?: boolean;
				received?: boolean;
				withdrawn?: boolean;
				undeliveredError?: Error;
				ackError?: boolean;
				bound?: boolean;
				home?: string;
			} = {},
		) {
			const lines: string[] = [];
			const acks: JsonObject[] = [];
			const operations: JsonObject[] = [];
			const resumed: Array<[string, string, string]> = [];
			const queued: Array<[string, string]> = [];
			const board: string[][] = [];
			let answerReads = 0;
			/** The working directory each read was given, by its first command word. */
			const cwds: Array<[string, string | undefined]> = [];
			let finish: (ok: boolean) => void = () => {};
			const claude: ClaudeDriver = {
				open: () => open,
				resume: async (session, message, cwd) => {
					resumed.push([session, message, cwd]);
					return {
						started,
						done: new Promise<boolean>((resolve) => {
							finish = resolve;
						}),
					};
				},
			};
			const codex: CodexDriver = {
				queue: async (thread, message) => {
					queued.push([thread, message]);
					return { id: "queue-item-1", offset: 0 };
				},
				received: () => received,
				withdraw: () => withdrawn,
				resume: async (thread, message, cwd) => {
					resumed.push([thread, message, cwd]);
					return true;
				},
			};
			let clock = Date.now();
			const runner = new Supervisor({
				env: { TEDIX_CONFIG_DIR: config, ...(home ? { HOME: home } : {}) },
				codex,
				claude,
				drivers: {
					devin: headlessLeadDriver(claude),
					opencode: headlessLeadDriver(claude),
				},
				now: () => clock,
				sleep: async (ms) => {
					clock += ms;
				},
				log: (line) => lines.push(line),
				read: async (args, _timeoutMs, _input, options) => {
					cwds.push([args[0]!, options?.cwd]);
					if (workToolCall(args)?.name === "wait_work_items")
						return { ...waitChanged(), actionReceipt: { verified: true } };
					if (
						args.some((arg) =>
							arg.includes("list_undelivered_work_interaction_responses"),
						)
					) {
						answerReads++;
						if (undeliveredError) throw undeliveredError;
						return {
							data: structuredClone(answers),
							observedAt: new Date().toISOString(),
							actionReceipt: { verified: true },
						} as JsonObject;
					}
					if (
						args.some((arg) => arg.includes("ack_work_interaction_delivery"))
					) {
						if (ackError) throw new Error("fixture ack unavailable");
						acks.push(workToolCall(args)!.input);
						return { data: [] };
					}
					if (workToolCall(args)?.name === "record_office_operation") {
						operations.push(workToolCall(args)!.input);
						return { recorded: true };
					}
					if (args.includes("delegate")) {
						board.push(args);
						return { id: WORK, reused: false, via: "session" };
					}
					if (args.includes("comment")) {
						board.push(args);
						return {};
					}
					if (args.includes("context"))
						return bound ? structuredClone(BINDING) : { status: "unbound" };
					if (args.includes("auth")) return structuredClone(AUTH);
					throw new Error(`unexpected read ${args.join(" ")}`);
				},
			});
			return {
				runner,
				lines,
				acks,
				operations,
				resumed,
				queued,
				board,
				cwds,
				get answerReads() {
					return answerReads;
				},
				finish: (ok: boolean) => finish(ok),
			};
		}

		test("a wait timeout performs no answer-list reads", async () => {
			sessions([SESSION, "codex"]);
			let answerReads = 0;
			const runner = new Supervisor({
				env: { TEDIX_CONFIG_DIR: config },
				codex: {} as CodexDriver,
				read: async (args) => {
					if (args.includes("context")) return structuredClone(BINDING);
					if (args.includes("auth")) return structuredClone(AUTH);
					const tool = workToolCall(args);
					if (tool?.name === "wait_work_items")
						return { ...waitChanged(), reason: "timeout", changes: [] };
					answerReads++;
					throw new Error("Answer polling is forbidden while waiting");
				},
			});
			for (let i = 0; i < 3; i++) await runner.drainAnswers(Date.now());
			expect(answerReads).toBe(0);
		});

		test("a real answer races Codex Stop and supervisor drain while acknowledgement is delayed", async () => {
			sessions([CODEX, "codex"]);
			const pending = answer(CODEX, "codex", 60_000);
			const state = join(config, "decision-capture", `${CODEX}.json`);
			let releaseAck!: () => void;
			let enteredAck!: () => void;
			const entered = new Promise<void>((resolve) => {
				enteredAck = resolve;
			});
			let clock = 0;
			const hook = runAwaitInput(
				{
					env: { TEDIX_CONFIG_DIR: config },
					cwd: config,
					stdin: JSON.stringify({
						hook_event_name: "Stop",
						session_id: CODEX,
						turn_id: "turn-1",
					}),
					write: () => {},
					read: async (args) => {
						const tool = workToolCall(args);
						if (tool?.name === "wait_work_items") return waitChanged();
						if (args.includes("context")) return structuredClone(BINDING);
						if (args.includes("auth")) return structuredClone(AUTH);
						if (tool?.name === "list_undelivered_work_interaction_responses")
							return {
								data: [pending, pending],
								observedAt: new Date().toISOString(),
							};
						if (tool?.name === "ack_work_interaction_delivery") {
							expect(tool.input.responseIds).toEqual([pending.responseId]);
							enteredAck();
							await new Promise<void>((resolve) => {
								releaseAck = resolve;
							});
							return { data: [] };
						}
						throw new Error("Unexpected hook read");
					},
				},
				{
					clock: () => clock,
					maxMs: 2000,
					sleep: async (ms) => {
						clock += ms;
						writeFileSync(
							state,
							JSON.stringify({
								token: "t2",
								requestId: REQUEST,
								host: "codex",
							}),
						);
					},
				},
			);
			await entered;
			const supervisor = drain([pending, pending]);
			expect(await supervisor.runner.tick()).toBe(0);
			expect(supervisor.queued).toEqual([]);
			expect(supervisor.resumed).toEqual([]);
			releaseAck();
			const output = await hook;
			expect(output.code).toBe(2);
			expect(output.message).toContain("Yes, ship it.");
			expect(await drain([pending]).runner.tick()).toBe(0);
		});

		test("a crash after the shared response claim remains unconfirmed across restart", async () => {
			sessions([CODEX, "codex"]);
			const pending = answer(CODEX, "codex", 60_000);
			const path = answerDeliveryPath(
				{ TEDIX_CONFIG_DIR: config },
				"codex",
				CODEX,
				`-w fixture:U-fixture-user:${pending.responseId}`,
			);
			mkdirSync(join(config, "supervisor", "deliveries"), { recursive: true });
			writeFileSync(path, JSON.stringify({ session: CODEX, state: "pending" }));
			const restarted = drain([pending]);
			expect(await restarted.runner.tick()).toBe(0);
			expect(restarted.acks).toEqual([]);
			expect(restarted.queued).toEqual([]);
			expect(restarted.lines.join(" ")).toContain("unconfirmed");
		});

		test("a supervisor holding the session lock excludes a hook claim", async () => {
			const env = { TEDIX_CONFIG_DIR: config };
			const lock = beginFileLock(
				answerDeliveryPath(env, "codex", CODEX, "session-lock"),
			);
			try {
				const result = await claimHookAnswers(
					{
						env,
						cwd: config,
						stdin: "",
						write: () => {},
						read: async () => {
							throw new Error("must not acknowledge");
						},
					},
					{ command: ["-w", "fixture"], user: "U-fixture-user" },
					CODEX,
					"codex",
					join(config, "question.json"),
					undefined,
					[answer(CODEX, "codex", 1000)],
					1000,
				);
				expect(result).toEqual([]);
			} finally {
				lock.release();
			}
		});

		for (const [host, native] of [
			["devin", "quiet-otter"],
			["opencode", "ses_abcdef012345AbCdEf01234567"],
		] as const) {
			test(`${host} resumes its exact native session once even when ack fails and more answers arrive`, async () => {
				sessions([native, host]);
				const firstAnswer = answer(native.toLowerCase(), host, 60_000);
				const first = drain([firstAnswer], { ackError: true });
				expect(await first.runner.tick()).toBe(1);
				expect(first.resumed[0]?.[0]).toBe(native);
				expect(first.acks).toEqual([]);
				const retry = drain([firstAnswer]);
				expect(await retry.runner.tick()).toBe(0);
				expect(retry.resumed).toEqual([]);
				expect(retry.acks).toHaveLength(1);
				const secondAnswer = answer(
					native.toLowerCase(),
					host,
					1000,
					"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
				);
				const added = drain([firstAnswer, secondAnswer]);
				expect(await added.runner.tick()).toBe(1);
				expect(added.resumed).toHaveLength(1);
				expect(added.acks.at(-1)?.responseIds).toEqual([
					secondAnswer.responseId,
				]);
				added.finish(true);
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(added.acks.at(-1)?.acknowledged).toBe(true);
			});

			test(`${host} respects binding, busy sessions and failed confirmation`, async () => {
				sessions([native, host]);
				const answers = [answer(native.toLowerCase(), host, 60_000)];
				const unbound = drain(answers, { bound: false });
				expect(await unbound.runner.tick()).toBe(0);
				expect(unbound.resumed).toEqual([]);
				mkdirSync(join(config, "agent-status"), { recursive: true });
				const status = join(
					config,
					"agent-status",
					`${host}-${native.toLowerCase()}.json`,
				);
				writeFileSync(
					status,
					JSON.stringify({
						state: "working",
						updatedAt: new Date().toISOString(),
					}),
				);
				const busy = drain(answers);
				expect(await busy.runner.tick()).toBe(0);
				expect(busy.resumed).toEqual([]);
				rmSync(status);
				const failed = drain(answers, { started: false });
				expect(await failed.runner.tick()).toBe(0);
				expect(failed.acks).toEqual([]);
				const recovered = drain(answers);
				expect(await recovered.runner.tick()).toBe(1);
				expect(recovered.resumed[0]?.[0]).toBe(native);
			});
		}

		test("supervisor metadata is content-free, coalesced and requires the same opt-in profile and tenant", async () => {
			sessions([CODEX, "codex"]);
			const pending = answer(CODEX, "codex", 60_000);
			const path = join(config, "agent-status.json");
			writeFileSync(path, JSON.stringify({ enabled: true, profile: "other" }));
			const wrongProfile = drain([pending]);
			expect(await wrongProfile.runner.tick()).toBe(1);
			expect(wrongProfile.operations).toEqual([]);
			writeFileSync(
				path,
				JSON.stringify({
					enabled: true,
					profile: "fixture",
					organization: "other",
				}),
			);
			const wrongTenant = drain([
				answer(CODEX, "codex", 1000, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
			]);
			expect(await wrongTenant.runner.tick()).toBe(1);
			expect(wrongTenant.operations).toEqual([]);
			writeFileSync(
				path,
				JSON.stringify({ enabled: true, profile: "fixture" }),
			);
			const matching = drain([
				answer(CODEX, "codex", 1000, "cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
			]);
			expect(await matching.runner.tick()).toBe(1);
			expect(matching.operations).toHaveLength(1);
			expect(matching.operations[0]).toMatchObject({
				source: "supervisor",
				reason: "delivery_confirmed",
				outcome: "success",
				sessionKey: CODEX,
			});
			expect(JSON.stringify(matching.operations)).not.toContain("Yes, ship it");
			expect(JSON.stringify(matching.operations)).not.toContain("Ship it?");
			expect(await matching.runner.tick()).toBe(0);
			expect(matching.operations).toHaveLength(1);
		});

		test("stale working state defers while fresh and resumes the exact session only after expiry", async () => {
			sessions([CODEX, "codex"]);
			mkdirSync(join(config, "agent-status"), { recursive: true });
			const path = join(config, "agent-status", `codex-${CODEX}.json`);
			writeFileSync(
				path,
				JSON.stringify({
					state: "working",
					updatedAt: new Date().toISOString(),
				}),
			);
			const fresh = drain([answer(CODEX, "codex", 60_000)]);
			expect(await fresh.runner.tick()).toBe(0);
			expect(fresh.queued).toEqual([]);
			writeFileSync(
				path,
				JSON.stringify({
					state: "working",
					updatedAt: new Date(Date.now() - 13 * 60 * 60_000).toISOString(),
				}),
			);
			const stale = drain([answer(CODEX, "codex", 60_000)]);
			expect(await stale.runner.tick()).toBe(1);
			expect(stale.queued[0]?.[0]).toBe(CODEX);
		});

		test("a protected checkout is rejected before any binding or authentication read", async () => {
			if (process.platform !== "darwin") return;
			sessions([SESSION, "codex"]);
			const cwd = join(process.env.HOME!, "Documents", "fixture");
			writeFileSync(
				join(config, "decision-capture", `${SESSION}.session.json`),
				JSON.stringify({ host: "codex", cwd }),
			);
			const run = drain([answer(SESSION, "codex", 60_000)]);
			expect(await run.runner.tick()).toBe(0);
			expect(run.cwds).toEqual([]);
			expect(run.lines.join("\n")).toContain("could not read");
			expect(run.lines.join("\n")).not.toContain("deadline elapsed");
		});

		test("a readable protected checkout is delivered normally", async () => {
			if (process.platform !== "darwin") return;
			sessions([SESSION, "codex"]);
			const home = mkdtempSync(join(tmpdir(), "tedix-tcc-ok-"));
			const cwd = join(home, "Documents", "fixture");
			mkdirSync(cwd, { recursive: true });
			try {
				writeFileSync(
					join(config, "decision-capture", `${SESSION}.session.json`),
					JSON.stringify({ host: "codex", cwd }),
				);
				const run = drain([answer(SESSION, "codex", 60_000)], { home });
				expect(await run.runner.tick()).toBe(1);
				expect(run.cwds.every(([, dir]) => dir === cwd)).toBe(true);
				expect(run.queued.map(([session]) => session)).toEqual([SESSION]);
				expect(run.acks).toHaveLength(1);
				expect(run.lines.join("\n")).not.toContain("not resumed headless");
			} finally {
				rmSync(home, { recursive: true, force: true });
			}
		});

		test("an uncertain Codex answer reuses its queue after restart until receipt is confirmed", async () => {
			sessions([SESSION, "codex"]);
			const answers = [answer(SESSION, "codex", 60_000)];
			const first = drain(answers, { received: false, withdrawn: false });
			expect(await first.runner.tick()).toBe(0);
			expect(first.queued).toHaveLength(1);
			expect(first.resumed).toEqual([]);
			expect(first.acks).toEqual([]);
			const retry = drain(answers, { received: false, withdrawn: false });
			expect(await retry.runner.tick()).toBe(0);
			expect(retry.queued).toEqual([]);
			expect(retry.resumed).toEqual([]);
			const confirmed = drain(answers);
			expect(await confirmed.runner.tick()).toBe(1);
			expect(confirmed.queued).toEqual([]);
			expect(confirmed.resumed).toEqual([]);
			expect(confirmed.acks).toHaveLength(1);
			const directory = join(config, "supervisor", "codex-queue");
			const retained = readdirSync(directory);
			expect(retained).toEqual([expect.stringMatching(/\.delivered\.json$/)]);
			expect(peek(join(directory, retained[0]!))?.via).toBe("codex_queue");
			const restarted = drain(answers);
			expect(await restarted.runner.tick()).toBe(0);
			expect(restarted.queued).toEqual([]);
			expect(restarted.resumed).toEqual([]);
		});

		test("a retained unconfirmed Codex queue excludes hooks after the supervisor unlocks", async () => {
			sessions([CODEX, "codex"]);
			const pending = answer(CODEX, "codex", 60_000);
			const first = drain([pending], { received: false, withdrawn: false });
			expect(await first.runner.tick()).toBe(0);
			expect(first.queued).toHaveLength(1);
			let hookAcks = 0;
			const hook = () =>
				claimHookAnswers(
					{
						env: { TEDIX_CONFIG_DIR: config },
						cwd: config,
						stdin: "",
						write: () => {},
						read: async () => {
							hookAcks++;
							return { data: [] };
						},
					},
					{ command: ["-w", "fixture"], user: "U-fixture-user" },
					CODEX,
					"codex",
					join(config, "question.json"),
					undefined,
					[pending],
					1000,
				);
			expect(await hook()).toEqual([]);
			expect(hookAcks).toBe(0);
			const confirmed = drain([pending]);
			expect(await confirmed.runner.tick()).toBe(1);
			expect(confirmed.queued).toEqual([]);
			expect(confirmed.resumed).toEqual([]);
			expect(confirmed.acks).toHaveLength(1);
			expect(await hook()).toEqual([]);
			expect(hookAcks).toBe(0);
		});

		test("a retained Codex answer resumes only after withdrawal succeeds", async () => {
			sessions([SESSION, "codex"]);
			const answers = [answer(SESSION, "codex", 60_000)];
			const first = drain(answers, { received: false, withdrawn: false });
			expect(await first.runner.tick()).toBe(0);
			const retry = drain(answers, { received: false, withdrawn: true });
			expect(await retry.runner.tick()).toBe(1);
			expect(retry.queued).toEqual([]);
			expect(retry.resumed).toHaveLength(1);
		});

		test("new answers cannot enqueue another batch while the prior queue is uncertain", async () => {
			sessions([SESSION, "codex"]);
			const answers = [answer(SESSION, "codex", 60_000)];
			expect(
				await drain(answers, {
					received: false,
					withdrawn: false,
				}).runner.tick(),
			).toBe(0);
			const retry = drain([
				...answers,
				answer(
					SESSION,
					"codex",
					30_000,
					"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
				),
			]);
			expect(await retry.runner.tick()).toBe(0);
			expect(retry.queued).toEqual([]);
			expect(retry.resumed).toEqual([]);
			expect(retry.acks).toEqual([]);
		});

		test("a damaged queue receipt does not start a replacement turn", async () => {
			sessions([SESSION, "codex"]);
			const answers = [answer(SESSION, "codex", 60_000)];
			expect(
				await drain(answers, {
					received: false,
					withdrawn: false,
				}).runner.tick(),
			).toBe(0);
			const directory = join(config, "supervisor", "codex-queue");
			writeFileSync(join(directory, readdirSync(directory)[0]!), "{");
			const retry = drain(answers);
			expect(await retry.runner.tick()).toBe(0);
			expect(retry.queued).toEqual([]);
			expect(retry.resumed).toEqual([]);
		});

		for (const kind of ["deleted", "file"] as const) {
			test(`${kind} checkout cannot poison another session's grouped answer read`, async () => {
				sessions([CLAUDE, "claude-code"], [CODEX, "codex"]);
				const unavailable = join(config, "old-checkout");
				mkdirSync(unavailable);
				rmSync(unavailable, { recursive: true });
				if (kind === "file") writeFileSync(unavailable, "not a directory");
				writeFileSync(
					join(config, "decision-capture", `${CLAUDE}.session.json`),
					JSON.stringify({ host: "claude-code", cwd: unavailable }),
				);
				const run = drain([
					answer(CLAUDE, "claude-code", 3 * 60 * 60 * 1000),
					answer(
						CODEX,
						"codex",
						60_000,
						"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
					),
				]);
				expect(await run.runner.tick()).toBe(1);
				expect(run.cwds.every(([, cwd]) => cwd === config)).toBe(true);
				expect(run.resumed).toEqual([]);
				expect(run.queued.map(([session]) => session)).toEqual([CODEX]);
				expect(run.acks).toHaveLength(1);
				expect(run.lines.some((line) => line.includes(unavailable))).toBe(true);
			});
		}

		test("reads resolve from the session's checkout without changing this process's directory", async () => {
			sessions([CLAUDE, "claude-code"]);
			const home = process.cwd();
			const run = drain([answer(CLAUDE, "claude-code", 3 * 60 * 60 * 1000)]);
			expect(await run.runner.tick()).toBe(1);
			expect(process.cwd()).toBe(home);
			expect(run.cwds.filter(([word]) => word === "setup")).toEqual([
				["setup", config],
			]);
			expect(
				run.cwds.filter(([, cwd]) => cwd === config).map(([word]) => word),
			).toEqual(["setup", "-w", "-w", "-w", "-w"]);
		});

		test("an unreadable answer list logs the read failure's reason once", async () => {
			sessions([CLAUDE, "claude-code"]);
			const run = drain([answer(CLAUDE, "claude-code", 60_000)], {
				undeliveredError: new Error(
					"Tedix CLI read failed (exit 1): Error: not signed in",
				),
			});
			expect(await run.runner.tick()).toBe(0);
			expect(await run.runner.tick()).toBe(0);
			expect(
				run.lines.filter((line) => line.includes("could not be read")),
			).toEqual([
				"undelivered answers could not be read for -w fixture: Tedix CLI read failed (exit 1): Error: not signed in",
			]);
		});

		test("decides by host, open session and age", () => {
			const base = { open: false, working: false };
			expect(
				answerAction({ ...base, host: "claude-code", ageMs: 1000 }).kind,
			).toBe("claude-resume");
			expect(
				answerAction({ ...base, host: "claude-code", ageMs: 1000, open: true }),
			).toEqual({
				kind: "wait",
				reason:
					"the Claude Code session is open in a terminal; its hooks deliver it",
			});
			expect(
				answerAction({
					...base,
					host: "claude-code",
					ageMs: OPEN_SESSION_GRACE_MS,
					open: true,
				}).kind === "wait" &&
					answerAction({
						...base,
						host: "claude-code",
						ageMs: OPEN_SESSION_GRACE_MS,
						open: true,
					}),
			).toMatchObject({ reason: expect.stringContaining("after 15 minutes") });
			expect(
				answerAction({
					...base,
					host: "claude-code",
					ageMs: 1000,
					open: undefined,
				}).kind,
			).toBe("wait");
			expect(answerAction({ ...base, host: "codex", ageMs: 1000 }).kind).toBe(
				"codex",
			);
			expect(
				answerAction({ ...base, host: "codex", ageMs: 1000, working: true })
					.kind,
			).toBe("wait");
			for (const host of ["claude-code", "codex"] as const)
				expect(
					answerAction({
						host,
						ageMs: 3 * 60 * 60 * 1000,
						open: true,
						working: true,
					}).kind,
				).toBe("wait");
		});

		test("resumes a closed Claude Code session headless, then records delivery and acknowledgement", async () => {
			sessions([CLAUDE, "claude-code"]);
			const run = drain([answer(CLAUDE, "claude-code", 60_000)]);
			expect(await run.runner.tick()).toBe(1);
			expect(run.lines.join("\n")).not.toContain(
				"undelivered answers could not be read",
			);
			expect(run.resumed).toEqual([
				[
					CLAUDE,
					'The user replied in Tedix OS: "Yes, ship it."\nThis is the user\'s own answer (not a tedi draft) to your question "Ship it?". Act on it as their reply.',
					config,
				],
			]);
			expect(run.acks).toEqual([
				{
					responseIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
					via: "supervisor_resume",
					acknowledged: false,
				},
			]);
			run.finish(true);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(run.acks.at(-1)).toEqual({
				responseIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
				via: "supervisor_resume",
				acknowledged: true,
			});
		});

		test("never resumes a Claude Code session open in a terminal, and logs why once", async () => {
			sessions([CLAUDE, "claude-code"]);
			const run = drain([answer(CLAUDE, "claude-code", 60_000)], {
				open: true,
			});
			expect(await run.runner.tick()).toBe(0);
			expect(await run.runner.tick()).toBe(0);
			expect(run.resumed).toEqual([]);
			expect(run.acks).toEqual([]);
			expect(run.lines).toEqual([
				expect.stringContaining("open in a terminal; its hooks deliver it"),
			]);
		});

		test("a resume that does not confirm the session records nothing", async () => {
			sessions([CLAUDE, "claude-code"]);
			const run = drain([answer(CLAUDE, "claude-code", 60_000)], {
				started: false,
			});
			expect(await run.runner.tick()).toBe(0);
			expect(run.acks).toEqual([]);
			expect(run.lines.join("\n")).toContain("did not confirm this session");
		});

		test("queues a human answer for a Codex session like a draft", async () => {
			sessions([CODEX, "codex"]);
			const run = drain([answer(CODEX, "codex", 60_000)]);
			expect(await run.runner.tick()).toBe(1);
			expect(run.queued).toHaveLength(1);
			expect(run.queued[0]![1]).toStartWith(
				'The user replied in Tedix OS: "Yes, ship it."',
			);
			expect(run.acks).toEqual([
				{
					responseIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
					via: "codex_queue",
					acknowledged: false,
				},
			]);
		});

		test("an overdue answer stays with an open originating session without new Work", async () => {
			sessions([CLAUDE, "claude-code"]);
			const run = drain([answer(CLAUDE, "claude-code", 3 * 60 * 60 * 1000)], {
				open: true,
			});
			expect(await run.runner.tick()).toBe(0);
			expect(await run.runner.tick()).toBe(0);
			expect(run.resumed).toEqual([]);
			expect(run.board).toEqual([]);
			expect(run.acks).toEqual([]);
			expect(run.lines).toHaveLength(1);
			expect(run.lines[0]).toContain("left undelivered");
		});

		test("an overdue answer resumes only its available originating session", async () => {
			sessions([CLAUDE, "claude-code"]);
			const run = drain([answer(CLAUDE, "claude-code", 3 * 60 * 60 * 1000)]);
			expect(await run.runner.tick()).toBe(1);
			expect(run.resumed[0]?.[0]).toBe(CLAUDE);
			expect(run.board).toEqual([]);
			expect(run.acks[0]).toMatchObject({
				via: "supervisor_resume",
				acknowledged: false,
			});
		});

		test("an overdue answer with a missing target remains undelivered", async () => {
			sessions([CLAUDE, "claude-code"]);
			const run = drain([answer(CODEX, "codex", 3 * 60 * 60 * 1000)]);
			expect(await run.runner.tick()).toBe(0);
			expect(run.queued).toEqual([]);
			expect(run.resumed).toEqual([]);
			expect(run.board).toEqual([]);
			expect(run.acks).toEqual([]);
			expect(run.answerReads).toBe(1);
		});
	});

	test("the LaunchAgent runs the given program with escaped arguments", () => {
		const plist = launchAgentPlist(["/opt/tedix & co/tedix", "supervise"], {
			PATH: "/usr/bin",
		});
		expect(plist).toContain("<string>/opt/tedix &amp; co/tedix</string>");
		expect(plist).toContain("<string>supervise</string>");
		expect(plist).toContain("<key>RunAtLoad</key>");
	});

	describe("loading the LaunchAgent", () => {
		let dir: string;
		const domain = "gui/501";
		const service = `${domain}/dev.tedix.supervisor`;
		const plist = () => join(dir, "agent.plist");
		const fake = () => join(dir, "launchctl");
		const calls = () =>
			readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
		const setState = (value: string) =>
			writeFileSync(join(dir, "state"), value);
		const load = () =>
			loadLaunchAgent(plist(), domain, systemLaunchctl(fake()), {
				attempts: 5,
				unloadAttempts: 5,
				sleep: async () => {},
			});

		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "tedix-launchctl-"));
			// Like launchd, bootout returns while the old job is still listed for
			// a couple of checks, and bootstrap refuses until it is gone.
			writeFileSync(
				fake(),
				`#!/bin/sh
dir="$(dirname "$0")"
echo "$*" >> "$dir/calls"
state="$(cat "$dir/state")"
case "$1" in
print)
	case "$state" in
	loaded) echo "state = running"; exit 0 ;;
	unloading2) echo unloading1 > "$dir/state"; exit 0 ;;
	unloading1) echo none > "$dir/state"; exit 0 ;;
	*) echo "Could not find service" >&2; exit 113 ;;
	esac ;;
bootout)
	if [ "$state" = loaded ]; then echo unloading2 > "$dir/state"; exit 0; fi
	echo "Boot-out failed: 3: No such process" >&2; exit 3 ;;
bootstrap)
	if [ "$state" = none ]; then echo loaded > "$dir/state"; exit 0; fi
	echo "Bootstrap failed: 5: Input/output error" >&2; exit 5 ;;
esac
exit 64
`,
				{ mode: 0o755 },
			);
			writeFileSync(plist(), "<plist/>");
		});
		afterEach(() => rmSync(dir, { recursive: true, force: true }));

		test("a fresh install ignores the not-loaded bootout", async () => {
			setState("none");
			expect(await load()).toBeUndefined();
			expect(calls()).toEqual([
				`bootout ${service}`,
				`print ${service}`,
				`bootstrap ${domain} ${plist()}`,
				`print ${service}`,
			]);
		});

		test("a reinstall waits for the old job to unload before bootstrapping", async () => {
			setState("loaded");
			expect(await load()).toBeUndefined();
			expect(calls().filter((call) => call.startsWith("bootstrap"))).toEqual([
				`bootstrap ${domain} ${plist()}`,
			]);
			expect(readFileSync(join(dir, "state"), "utf8").trim()).toBe("loaded");
		});

		test("a bootstrap that never loads reports launchctl's error", async () => {
			setState("broken");
			const error = await load();
			expect(error).toContain("exit 5");
			expect(error).toContain("Input/output error");
		});
	});
});

describe("Codex transcript acknowledgment", () => {
	const message = "Explicit Work handoff fixture: a complete unique message";
	test("requires the complete message in a received user record", () => {
		for (const row of [
			{ type: "event_msg", payload: { type: "user_message", message } },
			{
				type: "response_item",
				payload: {
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: message }],
				},
			},
		])
			expect(codexMessageReceived(JSON.stringify(row), message)).toBe(true);
	});
	test("rejects diagnostic echoes, assistant text and incomplete records", () => {
		for (const row of [
			{
				type: "response_item",
				payload: { type: "custom_tool_call", input: message },
			},
			{ type: "event_msg", payload: { type: "item_completed", message } },
			{
				type: "response_item",
				payload: {
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: message }],
				},
			},
			{
				type: "event_msg",
				payload: { type: "user_message", message: message.slice(0, 20) },
			},
		])
			expect(codexMessageReceived(JSON.stringify(row), message)).toBe(false);
		expect(codexMessageReceived('{"type":"event_msg",', message)).toBe(false);
	});
});

describe("explicit exact-chat Work pickup", () => {
	const WORK = "77777777-7777-4777-8777-777777777777";
	test("commit pickup waits for readiness and confirms one delivery across restart", async () => {
		const env = { TEDIX_CONFIG_DIR: config };
		const route = {
			workspace: "fixture",
			organization: "org_fixture",
			receiverId: "44444444-4444-4444-8444-444444444444",
			projectId: PROJECT,
			repository: "https://example.invalid/repo.git",
			session: SESSION,
			cwd: config,
		};
		writeFileSync(
			join(config, "commit-handoffs.json"),
			JSON.stringify([route]),
		);
		writeFileSync(
			join(config, "decision-capture", `${SESSION}.session.json`),
			JSON.stringify({ host: "codex", cwd: config }),
		);
		const manifest = {
			version: 1,
			workItemId: WORK,
			projectId: PROJECT,
			repository: route.repository,
			sourceCommit: "a".repeat(40),
			sha256: "b".repeat(64),
			size: 1,
			parts: 1,
			checks: "reported fixture validation",
		};
		const path = REQUEST;
		const request = {
			id: path,
			version: 1,
			state: "open",
			workItemId: WORK,
			requestedFromType: "external_agent",
			requestedFromId: route.receiverId,
			kind: "handoff",
			metadata: { schema: "commit-handoff-v1", manifest, partIds: [PROJECT] },
		};
		let ready = false;
		let clock = Date.now();
		const queued: string[] = [];
		const deps = {
			env,
			now: () => clock,
			log: () => {},
			codex: {
				resolveTranscript: async () => true,
				queue: async (_thread: string, message: string) => {
					queued.push(message);
					return { id: "commit-queue", offset: 0 };
				},
				received: () => true,
				withdraw: () => false,
				resume: async () => false,
			},
			read: async (args: string[], _timeout: number, input?: string) => {
				if (args.includes("show"))
					return { ...BINDING, organization: route.organization };
				if (args.includes("auth"))
					return {
						...AUTH,
						storedLogin: {
							...AUTH.storedLogin,
							accessToken: { selectedOrganizations: [route.organization] },
						},
					};
				if (args.includes("context"))
					return { id: WORK, projectId: PROJECT, disposition: "accepted" };
				if (args.includes("readiness")) return { workItemId: WORK, ready };
				if (args.includes("interaction-audit-list"))
					return { data: [{ request }], hasMore: false };
				if (args.includes("interaction-get")) return { request };
				throw new Error("Unexpected commit pickup read");
			},
		};
		const runner = new Supervisor(deps);
		expect(await runner.pickupCommitHandoffs()).toBe(0);
		expect(queued).toHaveLength(0);
		ready = true;
		clock += 11 * 60_000;
		expect(await runner.pickupCommitHandoffs()).toBe(1);
		expect(queued[0]).toContain("commit-handoff");
		expect(queued[0]).toContain("own fresh Work Attempt");
		expect(await new Supervisor(deps).pickupCommitHandoffs()).toBe(0);
		expect(queued).toHaveLength(1);
	});

	test("retains offline Work, delivers on reconnect, and suppresses repeats across restart", async () => {
		const { recordDelegation, readDelegations } =
			await import("./delegation-ledger");
		const env = { TEDIX_CONFIG_DIR: config };
		writeFileSync(
			join(config, "decision-capture", `${SESSION}.session.json`),
			JSON.stringify({ host: "codex", cwd: config }),
		);
		recordDelegation(env, SESSION, {
			id: WORK,
			title: "Fixture Work",
			via: "session",
			to: `codex:${SESSION}`,
			workspace: "fixture",
			createdAt: new Date().toISOString(),
			launch: true,
			projectId: PROJECT,
			orgId: PROJECT,
		});
		let online = false;
		let calls = 0;
		const codex: CodexDriver = {
			resolveTranscript: async () => online,
			queue: async (thread) => {
				expect(thread).toBe(SESSION);
				calls++;
				return { id: "queued-work", offset: 0 };
			},
			received: () => true,
			withdraw: () => {
				throw new Error("must not resume a confirmed queue");
			},
			resume: async () => {
				throw new Error("must not create a second turn");
			},
		};
		let clock = Date.now();
		const deps = {
			env,
			codex,
			now: () => clock,
			log: () => {},
			read: async (args: string[]) => {
				if (args.includes("context")) return structuredClone(BINDING);
				if (args.includes("auth")) return structuredClone(AUTH);
				if (args.includes("readiness"))
					return { workItemId: WORK, ready: true };
				if (
					args.some((arg) =>
						arg.includes("list_undelivered_work_interaction_responses"),
					)
				)
					return { data: [], observedAt: new Date().toISOString() };
				throw new Error(args.join(" "));
			},
		};
		const runner = new Supervisor(deps);
		expect(await runner.tick()).toBe(0);
		expect(calls).toBe(0);
		expect(readDelegations(env, SESSION)[0]?.deliveredAt).toBeUndefined();
		online = true;
		clock += 11 * 60_000;
		expect(await runner.tick()).toBe(1);
		expect(readDelegations(env, SESSION)[0]?.deliveredAt).toBeDefined();
		expect(await new Supervisor(deps).tick()).toBe(0);
		expect(calls).toBe(1);
	});
});

describe("privacyProtected", () => {
	test("names the macOS folders that need an access check", () => {
		const home = "/Users/ada";
		for (const path of [
			"/Users/ada/Documents",
			"/Users/ada/Documents/GitHub/acme",
			"/Users/ada/Desktop/x",
			"/Users/ada/Downloads/x",
			"/Users/ada/Library/Mobile Documents/com~apple~CloudDocs/x",
		])
			expect(privacyProtected(path, home, "darwin")).toBe(true);
		for (const path of [
			"/Users/ada/.codex/worktrees/b515/acme",
			"/Users/ada/DocumentsArchive/acme",
			"/tmp/acme",
		])
			expect(privacyProtected(path, home, "darwin")).toBe(false);
		expect(privacyProtected("/Users/ada/Documents/acme", home, "linux")).toBe(
			false,
		);
	});
});

describe("protectedResumeReason", () => {
	test("allows readable protected checkouts and explains failed access", () => {
		const env = { HOME: "/Users/ada" };
		expect(
			protectedResumeReason("/Users/ada/Documents/acme", env, "darwin"),
		).toContain("outside Documents, Desktop and Downloads");
		expect(
			protectedResumeReason("/Users/ada/code/acme", env, "darwin"),
		).toBeUndefined();
		expect(
			protectedResumeReason("/Users/ada/Documents/acme", env, "linux"),
		).toBeUndefined();
		const home = mkdtempSync(join(tmpdir(), "tedix-tcc-readable-"));
		const cwd = join(home, "Documents", "acme");
		mkdirSync(cwd, { recursive: true });
		try {
			expect(
				protectedResumeReason(cwd, { HOME: home }, "darwin"),
			).toBeUndefined();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("an unreadable protected checkout is not resumed headless", async () => {
		if (process.platform !== "darwin") return;
		const home = mkdtempSync(join(tmpdir(), "tedix-tcc-"));
		const cwd = join(home, "Documents", "acme");
		const env = { HOME: home, TEDIX_CONFIG_DIR: join(home, ".tedix") };
		try {
			expect(await codexDriver(env).resume("thread", "hi", cwd)).toBe(false);
			const run = await claudeDriver(env).resume("session", "hi", cwd);
			expect(run.started).toBe(false);
			expect(await run.done).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("Lead duty", () => {
	const leadConfig = (extra = {}) => ({
		enabled: true,
		workspace: "fixture",
		organization: "org_fixture",
		cwd: "/tmp",
		playbook: "os://fixture/playbook",
		status: "os://fixture/status",
		executors: [
			{ executor: "devin", session: "lead-fixture" },
			{ executor: "codex", session: SESSION },
			{ executor: "claude-code", session: REQUEST },
		],
		...extra,
	});
	function setup(run: LeadRun, extra = {}) {
		writeFileSync(
			join(config, "supervisor-lead.json"),
			JSON.stringify(leadConfig(extra)),
		);
		let now = Date.now();
		const health: JsonObject[] = [];
		const lines: string[] = [];
		const deps = {
			env: { TEDIX_CONFIG_DIR: config },
			run,
			now: () => now,
			log: (line: string) => lines.push(line),
			read: async (args: string[]) => {
				expect(args.slice(0, 4)).toEqual([
					"--workspace",
					"fixture",
					"--organization",
					"org_fixture",
				]);
				const report = JSON.parse(args.at(-1)!);
				health.push(report);
				return report;
			},
		};
		return {
			duty: new LeadDuty(deps),
			restart: () => new LeadDuty(deps),
			advance: (ms: number) => {
				now += ms;
			},
			health,
			lines,
		};
	}
	test("default 20-minute cadence survives restart and fires at the boundary", async () => {
		let calls = 0;
		const f = setup(async () => {
			calls++;
			return true;
		});
		await f.duty.tick(true);
		f.advance(20 * 60_000 - 1);
		await f.restart().tick(true);
		expect(calls).toBe(1);
		f.advance(1);
		await f.restart().tick(true);
		expect(calls).toBe(2);
	});
	test("configured cadence also backs off after all executors fail", async () => {
		let calls = 0;
		const f = setup(
			async () => {
				calls++;
				return false;
			},
			{ intervalMinutes: 3 },
		);
		await f.duty.tick(true);
		expect(calls).toBe(3);
		expect(f.duty.failed).toBe(true);
		f.advance(179_999);
		await f.duty.tick(true);
		expect(calls).toBe(3);
		f.advance(1);
		await f.duty.tick(true);
		expect(calls).toBe(6);
	});
	test("single flight across ticks and supervisor instances, even when overdue", async () => {
		let finish!: (ok: boolean) => void;
		let calls = 0;
		const f = setup(async () => {
			calls++;
			return await new Promise<boolean>((resolve) => {
				finish = resolve;
			});
		});
		await f.duty.tick();
		f.advance(40 * 60_000);
		await f.duty.tick();
		await f.restart().tick(true);
		expect(calls).toBe(1);
		finish(true);
		await f.duty.tick(true);
	});
	test("a retained live child blocks a pass after supervisor restart", async () => {
		let calls = 0;
		const f = setup(async () => {
			calls++;
			return true;
		});
		mkdirSync(join(config, "supervisor"), { recursive: true });
		writeFileSync(
			join(config, "supervisor", "lead-state.json"),
			JSON.stringify({ startedAt: 0, pid: process.pid }),
		);
		await f.duty.tick(true);
		expect(calls).toBe(0);
	});
	test("fallback waits for failure, follows order, stops at success and reports it", async () => {
		const calls: string[] = [];
		let fail!: (ok: boolean) => void;
		const f = setup(async (options, executor, prompt) => {
			expect(options.intervalMinutes).toBe(20);
			expect(prompt).toContain(options.playbook);
			expect(prompt).toContain(options.status);
			calls.push(executor.executor);
			return executor.executor === "devin"
				? await new Promise<boolean>((resolve) => {
						fail = resolve;
					})
				: true;
		});
		await f.duty.tick();
		expect(calls).toEqual(["devin"]);
		fail(false);
		await f.duty.tick(true);
		expect(calls).toEqual(["devin", "codex"]);
		expect(f.lines.join("\n")).toContain("fallback to codex");
		expect(f.health.map((r) => r.executor)).toEqual(["devin", "codex"]);
		expect(f.health[1]?.topReason.reason).toContain(
			"after fallback from devin",
		);
		expect(f.health[1]?.lane).toMatch(/^task-[0-9a-f]{16}$/);
		expect(f.duty.failed).toBe(false);
		expect(readDutyStatuses({ TEDIX_CONFIG_DIR: config })[0]).toMatchObject({
			kind: "task",
			state: "waiting",
			lastExecutor: "codex",
			lastExitCode: null,
			lastProblem: null,
		});
	});
	test("launch errors fall back", async () => {
		const calls: string[] = [];
		const f = setup(async (_, executor) => {
			calls.push(executor.executor);
			if (executor.executor === "devin") throw new Error("not logged in");
			return true;
		});
		await f.duty.tick(true);
		expect(calls).toEqual(["devin", "codex"]);
	});
	test("disabled and invalid configurations launch nothing", async () => {
		let calls = 0;
		const f = setup(
			async () => {
				calls++;
				return true;
			},
			{ enabled: false },
		);
		await f.duty.tick(true);
		writeFileSync(
			join(config, "supervisor-lead.json"),
			JSON.stringify(leadConfig({ intervalMinutes: 0 })),
		);
		await f.duty.tick(true);
		expect(calls).toBe(0);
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
	test("uses explicit conversations for every harness without changing permissions", () => {
		expect(
			leadCommand({ executor: "devin", session: SESSION }, "in", "out").args,
		).toEqual([
			"--cloud",
			"-r",
			SESSION,
			"-p",
			"--prompt-file",
			"in",
			"--export",
			"out",
		]);
		expect(
			leadCommand({ executor: "codex", session: SESSION }, "in", "out").args,
		).toContain("resume");
		expect(
			leadCommand({ executor: "claude-code", session: SESSION }, "in", "out")
				.args,
		).toContain("--resume");
		expect(
			leadCommand({ executor: "opencode", session: "ses_Fixture" }, "in", "out")
				.args,
		).toEqual(["run", "--session", "ses_Fixture", "--format", "json"]);
	});
	for (const mode of [
		"success",
		"nonzero",
		"error",
		"wrong-session",
		"no-receipt",
		"turn-failed",
	]) {
		test(`requires exact-session receipt and successful exit: ${mode}`, async () => {
			const bin = join(config, "bin");
			mkdirSync(bin);
			writeFileSync(
				join(bin, "codex"),
				`#!${process.execPath}\n${mode === "no-receipt" ? "" : `console.log(JSON.stringify({type:'thread.started',thread_id:'${mode === "wrong-session" ? REQUEST : SESSION}'}));`}\n${mode === "error" ? "console.log(JSON.stringify({type:'error'}));" : ""}\n${mode === "turn-failed" ? "console.log(JSON.stringify({type:'turn.failed'}));" : ""}\nprocess.exit(${mode === "nonzero" ? 1 : 0});`,
				{ mode: 0o700 },
			);
			let pid = 0;
			const ok = await leadRunner(
				{ PATH: bin, TEDIX_CONFIG_DIR: config },
				async () => agentInfo(),
			)(
				options,
				{ executor: "codex", session: SESSION },
				"one pass",
				(value) => {
					pid = value;
				},
			);
			expect(pid).toBeGreaterThan(0);
			expect(ok).toBe(mode === "success");
		});
	}
	test("missing executable fails without hanging", async () => {
		expect(
			await leadRunner(
				{ PATH: "/nonexistent", TEDIX_CONFIG_DIR: config },
				async () => agentInfo(),
			)(options, { executor: "codex", session: SESSION }, "one pass", () => {}),
		).toBe(false);
	});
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
	test("supervisor --once waits for the Lead duty while regular ticks stay responsive", async () => {
		writeFileSync(
			join(config, "supervisor-lead.json"),
			JSON.stringify({
				...options,
				executors: [{ executor: "codex", session: SESSION }],
			}),
		);
		let finish!: (ok: boolean) => void;
		const runner = new Supervisor({
			env: { TEDIX_CONFIG_DIR: config },
			codex: {} as CodexDriver,
			read: async () => ({}),
			leadRun: async () =>
				await new Promise<boolean>((resolve) => {
					finish = resolve;
				}),
			log: () => {},
		});
		await runner.tick();
		let finished = false;
		const once = runner.tick(true).then(() => {
			finished = true;
		});
		await Promise.resolve();
		expect(finished).toBe(false);
		finish(true);
		await once;
		expect(finished).toBe(true);
	});
});

test("a failed health write never falls back after a successful Lead pass", async () => {
	writeFileSync(
		join(config, "supervisor-lead.json"),
		JSON.stringify({
			enabled: true,
			workspace: "fixture",
			organization: "org_fixture",
			cwd: "/tmp",
			playbook: "fixture",
			status: "fixture",
			executors: [
				{ executor: "codex", session: SESSION },
				{ executor: "claude-code", session: REQUEST },
			],
		}),
	);
	let calls = 0;
	const duty = new LeadDuty({
		env: { TEDIX_CONFIG_DIR: config },
		run: async () => {
			calls++;
			return true;
		},
		read: async () => {
			throw new Error("offline");
		},
		log: () => {},
	});
	await duty.tick(true);
	expect(calls).toBe(1);
	expect(duty.failed).toBe(false);
});
