import cliNativeEndpoints from "@tedix/api-contract/assets/cli-native-endpoints.v1.json";
import { WorkAttemptSchema } from "@tedix/api-contract/schemas/work-attempts";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDelegations, recordDelegation } from "./delegation-ledger";
import { TedixHomeClient } from "./home-client";
import type { TedixHomeClientOptions } from "./home-client-options";
import { setProcessTableReader } from "./host-ancestry";
import { AGENT_SESSION_ENV } from "./lane-child-env";
import { createLaneHeartbeat, createLaneStepSender } from "./lane-heartbeat";
import { latestLeaseAttempt } from "./lane-dispatch-calls";
import { createLeaseWatch } from "./lane-leases";
import { TEDIX_CONNECT_MCP_URL } from "./oauth-scope-selection";
import { stripControlChars } from "./terminal";
import { createRunStepLog } from "./lane-steps";
import { parseOptions } from "./options";
import type { WorkAttemptKey, WorkAttemptStore } from "./work-attempt-store";
import {
	assertHandoffPolicy,
	buildHandoffBundle,
	renderHandoffPrompt,
} from "./work-handoff-context";
import { WORK_EXIT_FAIL } from "./work-identity";
import type { NativeBootstrapEntry } from "./native-bootstrap-cache";
import { callConfiguredNativeTool } from "./work-native";
import { nativeCommands } from "./work-native-catalog";
import {
	nativeBootstrapFixture,
	nativeClientFixture,
	TEST_ORG,
} from "./work-native.test-support";
import { WORK_NATIVE_ENDPOINTS } from "./work-native-endpoints";
import { runWork, type WorkContext, type WorkOptions } from "./work";
import * as workError from "./work-error";
import { fail } from "./work-output";
import { printCliError } from "./index";

const previousConfigDir = process.env.TEDIX_CONFIG_DIR;
const previousLaneAgentStore = process.env.TEDIX_LANE_AGENT_STORE;
let testConfigDir: string;

// Fictional sessions must not read the operator's credential/session store.
beforeAll(() => {
	testConfigDir = mkdtempSync(join(tmpdir(), "tedix-work-config-"));
	process.env.TEDIX_CONFIG_DIR = testConfigDir;
	// A dispatcher lane exports its own store, which would win over
	// TEDIX_CONFIG_DIR and leak real sessions into these tests.
	delete process.env.TEDIX_LANE_AGENT_STORE;
});
afterAll(() => {
	if (previousConfigDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
	else process.env.TEDIX_CONFIG_DIR = previousConfigDir;
	if (previousLaneAgentStore === undefined)
		delete process.env.TEDIX_LANE_AGENT_STORE;
	else process.env.TEDIX_LANE_AGENT_STORE = previousLaneAgentStore;
	rmSync(testConfigDir, { recursive: true, force: true });
});

const ITEM = "11111111-1111-4111-8111-111111111111";
const ATTEMPT = "22222222-2222-4222-8222-222222222222";
const SESSION = "codex:33333333-3333-4333-8333-333333333333";
const ATTEMPT_KEY = {
	workspace: "test",
	actor: "credential",
	agentSession: SESSION,
	workItemId: ITEM,
};
function attemptRow(fields: Record<string, unknown>) {
	const time = "2026-10-07T12:00:00Z";
	return {
		id: ATTEMPT,
		attemptNumber: 1,
		executorType: "external_agent",
		executorId: "fixture-agent",
		externalSessionKey: null,
		runtimeState: "running",
		outcome: null,
		startedAt: time,
		heartbeatAt: time,
		expiresAt: null,
		finishedAt: null,
		summary: null,
		...fields,
	};
}
function boardRow(fields: Record<string, unknown> = {}) {
	return {
		id: ITEM,
		title: "Work",
		disposition: "accepted",
		workKind: "coding",
		riskLevel: "low",
		priority: "normal",
		projectId: null,
		createdAt: "2026-10-07T12:00:00.000Z",
		landedAt: null,
		activeAttempt: null,
		...fields,
	};
}

const resolvedItem = {
	view: "resolve",
	data: [boardRow()],
	pagination: { limit: 2, offset: 0, total: 1, hasMore: false },
};

function makeContext(
	work: WorkOptions = {},
	activeAttempt?: string,
	respond?: (source: string) => unknown,
	settings: {
		json?: boolean;
		authSource?: string;
		bootstrap?: () => unknown;
	} = {},
) {
	const attempts = new Map<string, string>();
	const key = (value: WorkAttemptKey) => JSON.stringify(value);
	const attemptStore: WorkAttemptStore = {
		get: (value) => attempts.get(key(value)) ?? null,
		set: (value, attemptId) => attempts.set(key(value), attemptId),
		remove: (value, attemptId) =>
			attempts.get(key(value)) === attemptId && attempts.delete(key(value)),
	};
	const options = { session: SESSION, ...work };
	if (activeAttempt)
		attemptStore.set(
			{ ...ATTEMPT_KEY, actor: options.as ?? "credential" },
			activeAttempt,
		);
	const { client, nativeCalls, sources } = nativeClientFixture(
		(source) =>
			respond
				? respond(source)
				: source.includes("start_work_attempt")
					? { attempt: { id: ATTEMPT, externalSessionKey: SESSION } }
					: { id: ITEM },
		settings.bootstrap,
	);
	const ctx: WorkContext = {
		client,
		color: { enabled: false },
		json: settings.json ?? true,
		workspace: "test",
		mcpUrl: "https://tenant.example/mcp",
		organizationId: TEST_ORG,
		authSource: settings.authSource,
		attemptStore,
		cleanupWorktrees: () => [],
		work: options,
	};
	return { ctx, sources, attemptStore, nativeCalls };
}

test("work handoff refuses a blocked readiness state with the board reason", async () => {
	const { ctx } = makeContext({}, undefined, (source) =>
		source.startsWith("work.get_work_item_readiness(")
			? {
					state: "approval_blocked",
					ready: false,
					reasons: [{ detail: "Release approval is pending" }],
				}
			: { data: [], nextCursor: null },
	);
	nativeCommands.set(ctx, { protocolSequence: {}, deadlineAt: Infinity });
	ctx.handoffLocalDiff = () => ({
		available: false,
		text: "",
		truncated: false,
	});
	const bundle = await buildHandoffBundle(ctx, ITEM, boardRow(), {});

	expect(() => assertHandoffPolicy(ITEM, bundle)).toThrow(
		"readiness=approval_blocked (Release approval is pending)",
	);
});

test("work handoff renders the local diff without transferring a live Attempt's authority", async () => {
	const { ctx } = makeContext({}, undefined, (source) =>
		source.startsWith("work.get_work_item_readiness(")
			? { state: "already_running", ready: false, reasons: [] }
			: {
					data: [attemptRow({ externalSessionKey: SESSION })],
					nextCursor: null,
				},
	);
	nativeCommands.set(ctx, { protocolSequence: {}, deadlineAt: Infinity });
	ctx.handoffLocalDiff = () => ({
		available: true,
		text: " M packages/cli/src/work.ts",
		truncated: true,
	});
	const bundle = await buildHandoffBundle(ctx, ITEM, boardRow(), {});

	expect(() => assertHandoffPolicy(ITEM, bundle)).not.toThrow();
	const prompt = renderHandoffPrompt(ctx.workspace, ITEM, bundle);
	expect(prompt).toContain("Local diff:\n M packages/cli/src/work.ts");
	expect(prompt).toContain("diff detail beyond 3000 characters");
	expect(prompt).toContain(`Authority: Attempt ${ATTEMPT} is running`);
	expect(prompt).toContain("Its authority does not transfer to you.");
});

test("batches lease reads over one scoped native connection and rejects a missing page", async () => {
	const missing = "55555555-5555-4555-8555-555555555555";
	const attempt = WorkAttemptSchema.parse({
		...attemptRow({ externalSessionKey: SESSION }),
		orgId: TEST_ORG,
		workItemId: ITEM,
		executorSessionId: null,
		runId: null,
		admissionId: null,
		metadata: {},
	});
	const fixture = makeContext({}, undefined, () => ({
		data: [],
		nextCursor: null,
		pages: [{ workItemId: ITEM, data: [attempt], nextCursor: null }],
	}));
	const connections = new Set<TedixHomeClient>();
	const call = spyOn(TedixHomeClient.prototype, "callTool").mockImplementation(
		function (this: TedixHomeClient, name, input) {
			connections.add(this);
			return fixture.ctx.client.callTool(name, input);
		},
	);
	const previous = process.env.TEDIX_MCP_BEARER_TOKEN;
	process.env.TEDIX_MCP_BEARER_TOKEN = "fixture-token";
	try {
		const latest = latestLeaseAttempt([
			"--workspace",
			"test",
			"--organization",
			TEST_ORG,
			"--url",
			TEDIX_CONNECT_MCP_URL,
		]);
		const [found, absent] = await Promise.allSettled([
			latest(ITEM),
			latest(missing),
		]);
		expect(found).toEqual({ status: "fulfilled", value: attempt });
		expect(absent).toEqual({
			status: "rejected",
			reason: new Error(`Missing Attempt page for ${missing}`),
		});
		expect(await latest(ITEM)).toEqual(attempt);
		expect(connections.size).toBe(1);
		expect(fixture.sources).toEqual([
			`work.list_work_attempt_cli_rows(${JSON.stringify({ workItemIds: [ITEM, missing], limit: 1 })})`,
			`work.list_work_attempt_cli_rows(${JSON.stringify({ workItemIds: [ITEM], limit: 1 })})`,
		]);
	} finally {
		call.mockRestore();
		if (previous === undefined) delete process.env.TEDIX_MCP_BEARER_TOKEN;
		else process.env.TEDIX_MCP_BEARER_TOKEN = previous;
	}
});

async function capture(
	args: string,
	ctx: WorkContext,
): Promise<{ code: number; out: string[]; err: string[] }> {
	const out: string[] = [];
	const err: string[] = [];
	const priorLog = console.log;
	const priorError = console.error;
	console.log = (...values: unknown[]) =>
		out.push(values.map(String).join(" "));
	console.error = (...values: unknown[]) =>
		err.push(values.map(String).join(" "));
	try {
		return { code: await runWork(args, ctx), out, err };
	} finally {
		console.log = priorLog;
		console.error = priorError;
	}
}

const workReadinessFixture = {
	workItemId: ITEM,
	derivedAt: "2026-12-10T12:00:00Z",
	gates: [],
};
const workWaitCursor = { workItemId: ITEM, event: 3, message: 0, response: 0 };
const workReadScope = "tedix --workspace 'test' --organization 'fixture' work";

test.each([
	{
		command: `readiness ${ITEM}`,
		payload: {
			...workReadinessFixture,
			state: "ready",
			ready: true,
			reasons: [],
		},
		lines: [`Ready. Next: ${workReadScope} start ${ITEM}`],
	},
	{
		command: `readiness ${ITEM}`,
		payload: {
			...workReadinessFixture,
			state: "landed_verifying",
			ready: false,
			reasons: [
				{ code: "landed_verifying", detail: "Waiting for its Check" },
				{ code: "approval_blocked", detail: "Release approval is pending" },
			],
		},
		lines: [
			"Not ready to start.",
			"- Waiting for its Check",
			"  Next: Open the verification Check and have its assigned reviewer finish it.",
			"- Release approval is pending",
			"  Next: Ask the designated approver to review the request.",
			`Details: ${workReadScope} show ${ITEM}`,
		],
	},
	{
		command: `wait ${ITEM}`,
		input: JSON.stringify({ timeoutMs: 0, interactionId: ATTEMPT }),
		payload: { reason: "timeout", cursor: workWaitCursor, changes: [] },
		lines: [
			"No changes yet.",
			`Next: ${workReadScope} wait ${ITEM} --input '${JSON.stringify({ interactionId: ATTEMPT, cursor: workWaitCursor })}'`,
		],
	},
	{
		command: "wait",
		input: JSON.stringify({ timeoutMs: 5000, interactionId: ATTEMPT }),
		payload: {
			reason: "changed",
			cursor: {
				interactionId: ATTEMPT,
				version: 2,
				state: "answered",
				draftId: null,
			},
			changes: [{ kind: "response", id: "answer", type: "answer" }],
		},
		lines: [
			"Work changed: Response received (answer).",
			`Next: ${workReadScope} wait --input '${JSON.stringify({ interactionId: ATTEMPT, timeoutMs: 5000, cursor: { interactionId: ATTEMPT, version: 2, state: "answered", draftId: null } })}'`,
		],
	},
	{
		command: `get ${ITEM}`,
		input: '{"detail":"full"}',
		payload: {
			workItem: boardRow({ title: "Verify release", version: 3 }),
			comments: [],
		},
		lines: [
			"Verify release (accepted), version 3.",
			`Next: ${workReadScope} show '${ITEM}'`,
		],
	},
])(
	"work read output for $command keeps the JSON payload behind --json",
	async ({ command, input, payload, lines }) => {
		const { ctx, sources } = makeContext({ input }, undefined, () => payload, {
			json: false,
		});
		ctx.organizationSelector = "fixture";
		expect(await capture(command, ctx)).toEqual({
			code: 0,
			out: [...lines],
			err: [],
		});
		expect(await capture(command, { ...ctx, json: true })).toEqual({
			code: 0,
			out: [JSON.stringify(payload)],
			err: [],
		});
		expect(sources).toHaveLength(2);
		expect(sources[0]).toBe(sources[1]);
	},
);

test.each([
	{
		command: "attempts",
		ledger: "attempt",
		rowsKey: "data",
		nextKey: "nextCursor",
	},
	{
		command: "evidence",
		ledger: "evidence",
		rowsKey: "data",
		nextKey: "nextCursor",
	},
	{
		command: "events",
		ledger: "event",
		rowsKey: "events",
		nextKey: "nextSequence",
	},
])(
	"work $command can reach the next ledger page using the printed cursor",
	async (fixture) => {
		const { command, ledger, rowsKey, nextKey } = fixture;
		const at = "2026-10-07T12:00:00Z";
		const next = command === "events" ? 1 : { at, id: ATTEMPT };
		const cursorArg = JSON.stringify(next);
		const secondId = "44444444-4444-4444-8444-444444444444";
		const row = (id: string, number: number) => {
			if (command === "attempts")
				return attemptRow({ id, attemptNumber: number });
			if (command === "events") {
				return {
					id,
					sequence: number,
					eventType: `event-${number}`,
					actorType: "system",
					actorId: "fixture",
					attemptId: null,
					occurredAt: at,
				};
			}
			return {
				id,
				attemptId: ATTEMPT,
				claimKey: "verification",
				disposition: "pending",
				kind: "test_report",
				uri: "https://example.test/receipt",
				label: null,
				submittedByType: "system",
				submittedById: "fixture",
				submittedAt: at,
				reviewedByType: null,
				reviewedById: null,
				reviewedAt: null,
				reviewReason: null,
			};
		};
		const first = row(ATTEMPT, 1);
		const second = row(secondId, 2);
		const base = { id: ITEM, limit: 1 };
		const after =
			command === "events" ? { afterSequence: next } : { cursor: next };
		const tool = `work.list_work_${ledger}_cli_rows`;
		const respond = (source: string) => {
			if (source === `${tool}(${JSON.stringify(base)})`)
				return { [rowsKey]: [first], [nextKey]: next };
			if (source === `${tool}(${JSON.stringify({ ...base, ...after })})`)
				return { [rowsKey]: [second], [nextKey]: null };
			throw new Error(`Unexpected call ${source}`);
		};
		const args = `${command} ${ITEM}`;
		const { ctx } = makeContext({ limit: 1 }, undefined, respond, {
			json: false,
		});
		const page = await capture(args, ctx);
		const more = page.out.filter((line) => line.startsWith("More: "));
		const printedArg = command === "events" ? cursorArg : `'${cursorArg}'`;
		expect(more).toEqual([
			`More: tedix work ${args} --limit 1 --cursor ${printedArg}`,
		]);
		const printedCursor = more[0]!
			.split(" --cursor ")[1]!
			.replace(/^'|'$/g, "");
		const { options } = parseOptions([
			"work",
			command,
			ITEM,
			"--cursor",
			printedCursor,
		]);
		const nextPage = await capture(args, {
			...ctx,
			work: { ...ctx.work, cursor: options.cursor },
		});
		expect(nextPage.code).toBe(0);
		expect(nextPage.out.join("\n")).toContain(
			command === "events" ? "event-2" : secondId.slice(0, 8),
		);
		expect(nextPage.out.filter((line) => line.startsWith("More: "))).toEqual(
			[],
		);
		if (command === "evidence") {
			const compact = await capture(args, {
				...ctx,
				json: true,
				work: { ...ctx.work, cursor: `${at},${ATTEMPT}` },
			});
			expect(compact.code).toBe(0);
			expect(JSON.parse(compact.out.join("\n"))).toEqual({
				data: [second],
				nextCursor: null,
			});
		}
	},
);

test.each([
	{
		verb: "context",
		mode: "full",
		input: { id: ITEM, detail: "full", includeRunState: true },
	},
	{ verb: "get", mode: "default", input: { id: ITEM } },
])(
	"work $verb avoids a false not-found for an epic after the $mode Work Item lookup",
	async ({ verb, input }) => {
		const epic = { workCase: { id: ITEM, title: "A delivery epic" } };
		const fixture = makeContext({}, undefined, (source) => {
			if (source === `work.get_work_items_by_id(${JSON.stringify(input)})`)
				throw new Error("MCP tool error: NOT_FOUND: Work Item not found");
			if (source === `work.get_work_case({"caseId":"${ITEM}"})`) return epic;
			throw new Error(`Unexpected call ${source}`);
		});
		const result = await capture(`${verb} ${ITEM}`, fixture.ctx);
		expect(result.code).toBe(0);
		expect(result.err).toEqual([]);
		expect(JSON.parse(result.out.join("\n"))).toEqual(epic);
	},
);

test.each([
	{ json: true, commentCount: 45 },
	{ json: false, commentCount: undefined },
])(
	"work context limits recent comments (json: $json)",
	async ({ json, commentCount }) => {
		const comments = Array.from({ length: 20 }, (_, i) => ({
			id: `comment-${i + 1}`,
			body: `Comment ${i + 1}`,
		}));
		const specification = {
			version: 7,
			parentWorkItemId: ATTEMPT,
			executorType: "external_agent",
			executorId: "fixture-agent",
			startAt: "2026-10-07T12:00:00.000Z",
			deadline: "2026-10-08T12:00:00.000Z",
		};
		const { ctx } = makeContext(
			{},
			undefined,
			() => ({
				workItem: { id: ITEM, ...specification },
				comments,
				commentCount,
			}),
			{ json },
		);
		const result = await capture(`context ${ITEM}`, ctx);
		expect(result.code).toBe(0);
		if (json) {
			expect(JSON.parse(result.out[0]!)).toMatchObject({
				...specification,
				commentCount: 45,
				recentComments: comments.slice(-5),
			});
		} else {
			expect(result.out).toContain("\nRecent comments (5 of 20):");
		}
	},
);

test("work delegate --done avoids losing the originating lead to a partial lookup", async () => {
	const workItem = { id: ITEM, disposition: "accepted" };
	const completed = { workItem: { ...workItem, disposition: "completed" } };
	const { ctx, sources } = makeContext(
		{ done: ITEM, note: "The result was verified." },
		undefined,
		(source) => {
			if (source.startsWith("work.get_work_items_by_id(")) {
				return {
					workItem:
						source ===
						`work.get_work_items_by_id(${JSON.stringify({ id: ITEM, detail: "full" })})`
							? {
									...workItem,
									metadata: { delegation: { leadSession: SESSION } },
								}
							: workItem,
				};
			}
			if (source.startsWith("work.add_work_item_comment(")) return { id: ITEM };
			if (source.startsWith("work.complete_work_item(")) return completed;
			throw new Error(`Unexpected call ${source}`);
		},
	);

	const result = await capture("delegate", ctx);
	expect(result.code).toBe(0);
	expect(JSON.parse(result.out.join("\n"))).toEqual(completed);
	expect(sources.map((source) => source.split("(")[0])).toEqual([
		"work.get_work_items_by_id",
		"work.add_work_item_comment",
		"work.complete_work_item",
	]);
});

test("recording a delegation again with different ID casing refreshes one entry", () => {
	const session = "case-insensitive-ledger";
	const entry = {
		id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		title: "Delegated work",
		via: "session" as const,
		workspace: "test",
		createdAt: "2026-10-07T12:00:00Z",
	};
	const updated = {
		...entry,
		id: entry.id.toUpperCase(),
		title: "Updated work",
	};
	recordDelegation(process.env, session, entry);
	recordDelegation(process.env, session, updated);

	expect(readDelegations(process.env, session)).toEqual([updated]);
});

test("a failed delegation ledger rename removes its temporary file", () => {
	const session = "failed-ledger-rename";
	const directory = mkdtempSync(join(testConfigDir, "rename-"));
	const ledgerDir = join(directory, "delegations");
	const filename = `${session}.json`;
	mkdirSync(join(ledgerDir, filename), { recursive: true });

	expect(() =>
		recordDelegation({ TEDIX_CONFIG_DIR: directory }, session, {
			id: ITEM,
			title: "Delegated work",
			via: "session",
			workspace: "test",
			createdAt: "2026-10-07T12:00:00Z",
		}),
	).toThrow(/rename/);
	expect(readdirSync(ledgerDir)).toEqual([filename]);
});

test("work delegate --done clears an already cancelled delegation without writing to the board", async () => {
	const detail = {
		workItem: {
			id: ITEM,
			disposition: "cancelled",
			metadata: { delegation: { leadSession: SESSION } },
		},
	};
	const { ctx, sources } = makeContext({ done: ITEM }, undefined, (source) => {
		if (source.startsWith("work.get_work_items_by_id(")) return detail;
		throw new Error(`Unexpected call ${source}`);
	});
	const delegation = {
		id: ITEM,
		title: "Delegated work",
		via: "session" as const,
		workspace: ctx.workspace,
		createdAt: "2026-10-07T12:00:00Z",
	};
	const other = { ...delegation, id: ATTEMPT };
	recordDelegation(process.env, SESSION, other);
	recordDelegation(process.env, SESSION, delegation);

	const result = await capture("delegate", ctx);

	expect(result.code).toBe(0);
	expect(sources.map((source) => source.split("(")[0])).toEqual([
		"work.get_work_items_by_id",
	]);
	expect(readDelegations(process.env, SESSION)).toEqual([other]);
});

test.each([
	[
		["list", "--changed-since", "December 1"],
		"work list --changed-since requires",
	],
	[["activity", "--since", "5"], "--since must be a duration"],
	[
		["list", "--changed-until", "2026-02-30T00:30:00+02:00"],
		"work list --changed-until requires",
	],
	[
		["settle", "11111111", "--outcome", "succeeded", "--commit", "abc"],
		"--commit requires a Git checkout",
	],
])(
	"rejects invalid Work input in %j before any gateway call",
	async (args, message) => {
		let calls = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				calls++;
				return new Response("Unexpected gateway request", { status: 400 });
			},
		});
		try {
			const cli = Bun.spawn(
				[
					process.execPath,
					join(import.meta.dir, "index.ts"),
					"work",
					...args,
					"--url",
					server.url.href,
				],
				{
					cwd: testConfigDir,
					env: {
						PATH: process.env.PATH,
						TEDIX_CONFIG_DIR: testConfigDir,
						TEDIX_MCP_BEARER_TOKEN: "fixture-token",
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			expect(await cli.exited).toBe(1);
			expect(await cli.stderr.text()).toContain(message);
			expect(calls).toBe(0);
		} finally {
			await server.stop(true);
		}
	},
);

test.each([
	["2028-02-29T00:30:00.123+02:00", "2028-02-28T22:30:00.123Z"],
	["clear", null],
])("work not-before accepts %s", async (input, startAt) => {
	const { ctx, sources } = makeContext();
	expect((await capture(`not-before ${ITEM} ${input}`, ctx)).code).toBe(0);
	expect(sources).toEqual([
		`work.update_work_item_specification(${JSON.stringify({ id: ITEM, startAt })})`,
	]);
});

test("assignment refusals keep the agent identity; human and dispatcher calls still work", async () => {
	const keys = [
		...AGENT_SESSION_ENV,
		"TEDIX_AGENT_SESSION",
		"TEDIX_EXTERNAL_AGENT",
		"TEDIX_LANE_AGENT_STORE",
		"CODEX_SANDBOX",
		"CURSOR_AGENT",
		"TEDIX_CLI_COMPONENT",
	];
	const saved = keys.map((key) => [key, process.env[key]] as const);
	for (const key of keys) delete process.env[key];
	setProcessTableReader(() => []);
	try {
		process.env.CLAUDE_CODE_SESSION_ID = "fixture-session";
		const denied = makeContext(
			{ executor: "claude-code" },
			undefined,
			() => ({
				code: "FORBIDDEN",
				status: 403,
				message: "No assignment access",
			}),
			{ json: false, authSource: "external-agent:fixture" },
		);
		const command = `edit ${ITEM}`;
		const result = await capture(command, denied.ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(denied.sources).toHaveLength(1);
		expect(result.err.join("\n")).toContain(
			"Ask the accountable Work Item owner",
		);
		expect(result.err.join("\n")).not.toContain("TEDIX_EXTERNAL_AGENT");

		denied.ctx.authSource = "stored-login:test";
		denied.ctx.json = true;
		// A caller-supplied session label cannot hide the native harness.
		denied.ctx.work.session = "cli:fixture";
		const retry = await capture(command, denied.ctx);
		expect(retry.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(retry.out.join("\n")).error).toMatchObject({
			code: "EXTERNAL_AGENT_IDENTITY_REQUIRED",
			status: 409,
		});
		expect(denied.sources).toHaveLength(1);

		const accept = makeContext(
			{ executor: "t3", doneWhen: "An exact result" },
			undefined,
			undefined,
			{ authSource: "stored-login:test" },
		);
		const refusedAccept = await capture(`accept ${ITEM}`, accept.ctx);
		expect(refusedAccept.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(refusedAccept.out.join("\n"))).toMatchObject({
			error: { code: "EXTERNAL_AGENT_IDENTITY_REQUIRED" },
			hint: expect.stringContaining("without --executor"),
		});
		expect(accept.nativeCalls).toEqual([]);

		delete accept.ctx.work.executor;
		expect((await capture(`accept ${ITEM}`, accept.ctx)).code).toBe(0);
		expect(accept.sources).toEqual([
			`work.accept_work_item(${JSON.stringify({
				id: ITEM,
				acceptanceContract: { version: 1, doneLooksLike: "An exact result" },
			})})`,
		]);

		delete process.env.CLAUDE_CODE_SESSION_ID;
		process.env.TEDIX_CLI_COMPONENT = "dispatcher";
		setProcessTableReader(() => [
			{ pid: process.pid, ppid: 42, command: "tedix" },
			{ pid: 42, ppid: 1, command: "claude" },
		]);
		const ownerChange = makeContext(
			{
				session: undefined,
				input: JSON.stringify({
					accountableOwnerType: null,
					accountableOwnerId: null,
				}),
			},
			undefined,
			undefined,
			{ authSource: "stored-login:test" },
		);
		const blocked = await capture(command, ownerChange.ctx);
		expect(blocked.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(blocked.out.join("\n")).reason).toBe(
			"EXTERNAL_AGENT_IDENTITY_REQUIRED",
		);
		expect(ownerChange.nativeCalls).toEqual([]);

		setProcessTableReader(() => []);
		delete process.env.TEDIX_CLI_COMPONENT;
		const human = makeContext(
			{ session: undefined, executor: "claude-code" },
			undefined,
			undefined,
			{ authSource: "stored-login:test" },
		);
		expect((await capture(command, human.ctx)).code).toBe(0);
		expect(human.sources).toHaveLength(1);

		process.env.TEDIX_CLI_COMPONENT = "dispatcher";
		const assignment = {
			executorReference: { type: "external_agent", id: "claude-code" },
			expectedWorkItemVersion: 2,
			idleReassignment: {
				fromExecutor: "any-local",
				unavailableSince: "2026-12-30T17:00:00.000Z",
				minimumIdleMinutes: 1,
				reason: "chosen",
			},
		};
		const dispatcher = makeContext(
			{ session: undefined, input: JSON.stringify(assignment) },
			undefined,
			undefined,
			{ authSource: "stored-login:test" },
		);
		expect((await capture(command, dispatcher.ctx)).code).toBe(0);
		expect(dispatcher.sources).toEqual([
			`work.update_work_item_specification(${JSON.stringify({ ...assignment, id: ITEM })})`,
		]);
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		setProcessTableReader();
	}
});

test("work list passes its parent and UTC change filters to the board", async () => {
	const { ctx, sources } = makeContext(
		{
			parent: ATTEMPT,
			changedSince: "2026-12-01",
			changedUntil: "2026-12-01T09:00:00Z",
		},
		undefined,
		() => ({
			view: "board",
			data: [],
			pagination: { limit: 20, offset: 0, total: 0, hasMore: false },
		}),
	);
	expect((await capture("list", ctx)).code).toBe(0);
	expect(sources).toHaveLength(1);
	expect(sources[0]).toContain('"changedSince":"2026-12-01T00:00:00.000Z"');
	expect(sources[0]).toContain('"changedUntil":"2026-12-01T09:00:00.000Z"');
	expect(sources[0]).toContain(`"parentWorkItemId":"${ATTEMPT}"`);
	expect(sources[0]).not.toContain('"disposition"');
	delete ctx.work.parent;
	delete ctx.work.changedSince;
	delete ctx.work.changedUntil;
	await capture("list", ctx);
	expect(sources[1]).toContain('"disposition":"accepted"');
	await capture("list", { ...ctx, work: { all: true } });
	expect(sources[2]).not.toContain('"disposition"');
});

test("work comments pages full comment bodies with their ids and authors", async () => {
	const longBody = `Ranked findings:\n1. ${"x".repeat(500)}`;
	const createdAt = "2026-12-11T10:00:00.000Z";
	const comments = Array.from({ length: 45 }, (_, i) => ({
		id: `comment-${String(i).padStart(2, "0")}`,
		authorType: "external_agent",
		authorId: `agent-${i}-identity`,
		body: i === 1 ? longBody : `Note ${i}`,
		createdAt,
	}));
	const cursorFor = (last: number) => ({
		at: createdAt,
		id: comments[last]!.id,
	});
	const fixture = makeContext({}, undefined, (source) => {
		const prefix = "work.list_work_item_comments(";
		expect(source).toStartWith(prefix);
		const { id, order, limit, cursor } = JSON.parse(
			source.slice(prefix.length, -1),
		);
		expect(id).toBe(ITEM);
		expect(order).toBe("oldest");
		expect(limit).toBeLessThanOrEqual(20);
		const start = cursor
			? comments.findIndex((row) => row.id === cursor.id) + 1
			: 0;
		if (cursor) expect(cursor).toEqual(cursorFor(start - 1));
		const end = start + limit;
		return {
			comments: comments.slice(start, end).map((row) => ({
				...row,
				workItemId: ITEM,
				orgId: TEST_ORG,
				metadata: null,
			})),
			commentCount: comments.length,
			commentsNextCursor: end < comments.length ? cursorFor(end - 1) : null,
		};
	});
	const list = (limit: number, cursor?: string, json = true) =>
		capture(`comments ${ITEM}`, {
			...fixture.ctx,
			work: { ...fixture.ctx.work, limit, cursor },
			json,
		});
	const all = await list(100);
	expect(all.code).toBe(0);
	expect(fixture.sources).toHaveLength(3);
	expect(JSON.parse(all.out.join("\n"))).toEqual({
		data: comments,
		total: 45,
		nextCursor: null,
	});

	const text = await list(10, undefined, false);
	expect(text.code).toBe(0);
	const out = text.out.join("\n");
	expect(out).toContain("comment-01  agent:agent-1-  2026-12-11 10:00 UTC");
	expect(out).toContain(`  1. ${"x".repeat(500)}`);
	expect(out).not.toContain("Note 10");
	expect(out).toContain(
		`tedix work comments ${ITEM} --limit 10 --cursor '${JSON.stringify(cursorFor(9))}'`,
	);
	const next = await list(10, JSON.stringify(cursorFor(9)));
	expect(JSON.parse(next.out[0]!)).toMatchObject({
		data: comments.slice(10, 20),
		nextCursor: cursorFor(19),
	});
});

test("every typed CLI endpoint is on the native allowlist", () => {
	const allowlist = new Set(cliNativeEndpoints.nativeDirectEndpoints);
	expect(
		Object.values(WORK_NATIVE_ENDPOINTS)
			.filter((endpoint) => !allowlist.has(endpoint))
			.sort(),
	).toEqual([]);
});

test("work recovery returns server rows and its next command keeps the page filters", async () => {
	const projectId = "55555555-5555-4555-8555-555555555555";
	const at = "2026-10-07T12:00:00.000Z";
	const cursor = { at, id: ITEM };
	const row = {
		id: ITEM,
		title: "Work with a blocked dependency",
		disposition: "accepted",
		workKind: "coding",
		riskLevel: "low",
		priority: "normal",
		projectId,
		accountableOwnerType: null,
		accountableOwnerId: null,
		sortAt: at,
		signals: ["dependencies_blocked"],
		blockingDependencyCount: 1,
		latestAttemptId: null,
		latestAttemptState: null,
		latestAttemptOutcome: null,
		latestAttemptFinishedAt: null,
		latestAttemptExpiresAt: null,
	};
	const first = {
		data: [row],
		nextCursor: cursor,
		hasMore: true,
		observedAt: at,
	};
	const last = {
		data: [{ ...row, id: ATTEMPT }],
		nextCursor: null,
		hasMore: false,
		observedAt: at,
	};
	const command = ["work", "recovery", "--project", projectId, "--limit", "1"];
	const cursorArg = JSON.stringify(cursor);
	const run = async (
		args: string[],
		expectedInput: Record<string, unknown>,
		page: unknown,
	) => {
		const { options } = parseOptions(args);
		const fixture = makeContext(
			{
				project: options.workProject,
				limit: options.limit,
				cursor: options.cursor,
			},
			undefined,
			() => page,
			{ json: options.json },
		);
		const result = await capture("recovery", fixture.ctx);
		expect(result.code).toBe(0);
		expect(result.err).toEqual([]);
		expect(fixture.sources).toEqual([
			`work.list_recovery_projection(${JSON.stringify(expectedInput)})`,
		]);
		return result.out;
	};
	const base = { projectId, limit: 1 };
	expect(await run(command, base, first)).toEqual([
		JSON.stringify(first, null, 2),
		`More: tedix work recovery --project ${projectId} --limit 1 --cursor '${cursorArg}'`,
	]);
	const next = [...command, "--cursor", cursorArg];
	expect(await run(next, { ...base, cursor }, last)).toEqual([
		JSON.stringify(last, null, 2),
	]);
});

test("work lead-time maps flags to a scope and prints no data for null", async () => {
	const project = "55555555-5555-4555-8555-555555555555";
	const epic = "66666666-6666-4666-8666-666666666666";
	const objective = "77777777-7777-4777-8777-777777777777";
	const read = async (work: WorkOptions, json = false) => {
		const { ctx, sources } = makeContext(
			work,
			undefined,
			() => ({ thisWeekMs: 93_600_000, lastWeekMs: null }),
			{ json },
		);
		return { ...(await capture("lead-time", ctx)), sources };
	};
	const org = await read({});
	expect(org.sources).toEqual([
		`work.get_lead_time(${JSON.stringify({ kind: "organization" })})`,
	]);
	expect(org.out).toEqual([
		"This week (last 7 days): 1d 2h",
		"Last week (previous 7 days): no data",
	]);
	expect((await read({ project, epic })).sources).toEqual([
		`work.get_lead_time(${JSON.stringify({ kind: "epic", projectId: project, epicId: epic })})`,
	]);
	expect((await read({ objective })).sources).toEqual([
		`work.get_lead_time(${JSON.stringify({ kind: "goal", objectiveId: objective })})`,
	]);
	expect(JSON.parse((await read({ project }, true)).out.join("\n"))).toEqual({
		thisWeekMs: 93_600_000,
		lastWeekMs: null,
	});
	await expect(read({ epic })).rejects.toThrow("--epic requires --project");
});

function activityEvent(id: string, createdAt: string) {
	return {
		id,
		workItemId: ITEM,
		workItemTitle: "Check board history",
		workItemDisposition: "accepted",
		eventType: "comment",
		authorType: "user",
		authorId: null,
		agentSession: null,
		agentHarness: null,
		settlement: null,
		body: "Work changed",
		createdAt,
	};
}

test("work activity does not omit later pages or include events older than --since", async () => {
	const project = "55555555-5555-4555-8555-555555555555";
	const { options } = parseOptions([
		"work",
		"activity",
		"--since",
		"1h",
		"--project",
		project,
		"--json",
	]);
	const now = Date.now();
	const event = (id: string, minutesAgo: number) =>
		activityEvent(id, new Date(now - minutesAgo * 60_000).toISOString());
	const newest = event("event-newest", 10);
	const recent = event("event-recent", 30);
	const old = event("event-old", 90);
	const cursor = { at: newest.createdAt, id: newest.id };
	const olderCursor = { at: old.createdAt, id: old.id };
	const fixture = makeContext(
		{ since: options.workSince, project: options.workProject },
		undefined,
		(source) =>
			source.includes('"cursor"')
				? { events: [recent, old], truncated: true, nextCursor: olderCursor }
				: { events: [newest], truncated: true, nextCursor: cursor },
		{ json: options.json },
	);

	const result = await capture("activity", fixture.ctx);
	expect(result.code).toBe(0);
	expect(JSON.parse(result.out.join("\n"))).toEqual({
		events: [newest, recent],
		truncated: false,
		nextCursor: null,
	});
	expect(fixture.sources).toEqual([
		`work.list_activity(${JSON.stringify({ projectId: project, limit: 100 })})`,
		`work.list_activity(${JSON.stringify({ projectId: project, limit: 100, cursor })})`,
	]);
});

test("work activity caps in-window history at 50 pages", async () => {
	const createdAt = new Date().toISOString();
	let pagesRead = 0;
	const { ctx } = makeContext({ since: "1h" }, undefined, () => {
		if (++pagesRead > 50) throw new Error("Read past the page cap");
		const id = `event-${pagesRead}`;
		return {
			events: [activityEvent(id, createdAt)],
			truncated: true,
			nextCursor: { at: createdAt, id },
		};
	});
	const result = await capture("activity", ctx);
	expect(result.code).toBe(0);
	expect(pagesRead).toBe(50);
	expect(JSON.parse(result.out[0]!)).toMatchObject({
		truncated: true,
		nextCursor: { at: createdAt, id: "event-50" },
		hint: expect.stringContaining("narrower --since"),
	});
});

test("work portfolio does not undercount ready items beyond the first 500 accepted items", async () => {
	const { ctx, sources } = makeContext({}, undefined, (source) => {
		if (source.startsWith("projects.get_project_portfolio("))
			return {
				data: [
					{
						project: {
							id: ITEM,
							name: "Orchard",
							metadata: { portfolioTitle: "Orchard research" },
						},
						byDisposition: { accepted: 501, proposed: 2, completed: 8 },
						health: "at_risk",
					},
					{
						project: { id: ATTEMPT, name: "Planning", metadata: null },
						byDisposition: { proposed: 1 },
						health: null,
					},
				],
			};
		if (
			source.startsWith("work.list_work_item_cli_rows(") &&
			source.includes('"offset":500')
		)
			return {
				view: "board",
				data: [
					boardRow({
						projectId: ITEM,
						readiness: { state: "ready", ready: true, reason: null },
					}),
				],
				pagination: { limit: 50, offset: 500, total: 501, hasMore: false },
			};
		if (source.startsWith("work.list_work_item_cli_rows("))
			return {
				view: "board",
				data: [],
				pagination: { limit: 1, offset: 0, total: 501, hasMore: true },
				readinessCounts: { ready: 3, notReady: 497, truncated: true },
			};
		throw new Error(`Unexpected call ${source}`);
	});
	const result = await capture("portfolio", ctx);
	expect(result.code).toBe(0);
	expect(JSON.parse(result.out[0]!)).toEqual({
		data: [
			{
				projectId: ITEM,
				name: "Orchard research",
				health: "at_risk",
				open: 503,
				ready: 4,
			},
			{ projectId: ATTEMPT, name: "Planning", health: null, open: 1, ready: 0 },
		],
	});
	expect(sources).toHaveLength(3);
});

test("work outcomes sends its filters and prints one row per bucket", async () => {
	const row = {
		workKind: "coding",
		tool: "codex",
		model: "gpt",
		effort: null,
		attempts: 4,
		succeeded: 3,
		landedUnverified: 0,
		waitingOnUser: 0,
		failed: 0,
		rejected: 0,
		cancelled: 0,
		expired: 1,
		reworked: 1,
		decidedByClef: 0,
		decidedByRules: 4,
		decidedByExplore: 0,
		tokensIn: 10,
		tokensOut: 5,
		costUsd: 3,
		successRate: 0.75,
		landedRate: 0.75,
		reworkRate: 0.25,
		costPerSuccessUsd: 1,
		timePerSuccessMs: 125_000,
		roundsPerSuccess: 1,
		pricedAttempts: 4,
		personWaitSamples: 0,
		averagePersonWaitSeconds: null,
	};
	const { options } = parseOptions([
		"work",
		"outcomes",
		"--project",
		ITEM,
		"--kind",
		"coding",
		"--since",
		"2026-12-01",
		"--until",
		"2026-12-08",
	]);
	const { ctx, sources } = makeContext(
		{
			project: options.workProject,
			kind: options.workKind,
			since: options.workSince,
			until: options.workUntil,
		},
		undefined,
		() => ({ observedAt: "2026-12-17T00:00:00.000Z", rows: [row] }),
		{ json: false },
	);
	const result = await capture("outcomes", ctx);
	expect(result.code).toBe(0);
	expect(sources).toEqual([
		`work.get_attempt_outcome_summary(${JSON.stringify({
			projectId: ITEM,
			workKind: "coding",
			since: "2026-12-01T00:00:00.000Z",
			until: "2026-12-08T00:00:00.000Z",
		})})`,
	]);
	expect(result.out[1]).toMatch(
		/^coding\s+codex\s+gpt\s+—\s+4\s+75%\s+75%\s+25%\s+25%\s+\$3\.00\s+\$1\.00\s+2m 5s$/,
	);
});

test("work find reports when matches were cut at the limit", async () => {
	const { ctx } = makeContext(
		{ limit: 2 },
		undefined,
		() => ({
			view: "resolve",
			data: [boardRow(), boardRow({ id: ATTEMPT })],
			pagination: { limit: 2, offset: 0, total: 5, hasMore: true },
		}),
		{ json: false },
	);
	const result = await capture("find orchard", ctx);
	expect(result.out.join("\n")).toContain("Showing 2 of 5 matches");
});

test.each([40, 80, 120, 160, 200, 300, undefined])(
	"work list and find preserve titles at stdout width %s",
	async (width) => {
		const title = `Publish the stable CLI with ${"界".repeat(55)} and keep the end of the title`;
		const reason = `Missing capability ${"runner-".repeat(30)}last`;
		const pagination = { limit: 1, total: 5, offset: 0, hasMore: true };
		const { activeAttempt, ...match } = boardRow({ title });
		const { ctx, nativeCalls } = makeContext(
			{ project: TEST_ORG, disposition: "accepted", kind: "coding", limit: 1 },
			undefined,
			(source) =>
				source.includes('"view":"resolve"')
					? { view: "resolve", data: [match], pagination }
					: {
							view: "board",
							data: [
								{
									...match,
									activeAttempt: { agentSession: SESSION, executorId: "codex" },
									readiness: {
										state: "capability_blocked",
										ready: false,
										reason,
									},
								},
							],
							pagination,
							readinessCounts: {
								ready: 0,
								notReady: 5,
								notReadyByReason: { capability_blocked: 5 },
								truncated: false,
							},
						},
			{ json: false },
		);
		ctx.color = { enabled: true };
		const stdout = process.stdout;
		const oldTty = Object.getOwnPropertyDescriptor(stdout, "isTTY");
		const oldColumns = Object.getOwnPropertyDescriptor(stdout, "columns");
		Object.defineProperties(stdout, {
			isTTY: { configurable: true, value: width !== undefined },
			columns: { configurable: true, value: width },
		});
		try {
			for (const command of ["list", "find stable CLI"]) {
				const result = await capture(command, ctx);
				expect(result.code, result.err.join("\n")).toBe(0);
				const text = stripControlChars(result.out.join("\n"));
				expect(text.replace(/\s/g, "")).toContain(title.replace(/\s/g, ""));
				expect(text).toContain(command === "list" ? ITEM.slice(0, 8) : ITEM);
				if (width !== undefined) {
					expect(
						Math.max(...text.split("\n").map((line) => Bun.stringWidth(line))),
					).toBeLessThanOrEqual(width);
					if (command === "list") {
						expect(text.replace(/\s/g, "")).toContain("running:codex:33333333");
					}
				} else {
					expect(text).toContain(title);
				}
			}
			expect(nativeCalls.at(-1)?.args).toMatchObject({
				searchText: "stable CLI",
				projectId: TEST_ORG,
				disposition: "accepted",
				workKind: "coding",
				limit: 1,
			});
		} finally {
			if (oldTty) Object.defineProperty(stdout, "isTTY", oldTty);
			else Reflect.deleteProperty(stdout, "isTTY");
			if (oldColumns) Object.defineProperty(stdout, "columns", oldColumns);
			else Reflect.deleteProperty(stdout, "columns");
		}
	},
);

test("work help selects a verb and suggests a correction for a typo", async () => {
	const { ctx } = makeContext();
	expect((await capture("", ctx)).code).toBe(1);
	const page = await capture("help comment", ctx);
	expect(page.code).toBe(0);
	expect(page.out[0]).toStartWith("Usage: tedix work comment");
	await expect(capture("help comit", ctx)).rejects.toThrow(
		"Did you mean comment",
	);
});

describe("work comment mutations", () => {
	const commentId = "existing-comment";

	test("reports the epic's permission error in JSON", async () => {
		const message = "You do not have permission to comment on this epic";
		const { ctx } = makeContext({}, undefined, (source) => {
			if (source.startsWith("work.add_work_item_comment("))
				return {
					code: "NOT_FOUND",
					status: 404,
					message: "Work Item not found",
				};
			if (source.startsWith("work.add_work_case_comment("))
				return { code: "FORBIDDEN", status: 403, message };
			throw new Error(`Unexpected call ${source}`);
		});

		const result = await capture(`comment ${ITEM} hi`, ctx);
		expect(JSON.parse(result.out[0]!).error).toMatchObject({
			reason: "FORBIDDEN",
			message,
		});
		expect(result.code).toBe(2);
	});

	test("refuses a keyed epic comment instead of posting it without the key", async () => {
		const fixture = makeContext(
			{ idempotencyKey: "k" },
			undefined,
			(source) => {
				if (source.startsWith("work.add_work_item_comment("))
					throw new Error("MCP tool error: NOT_FOUND: Work Item not found");
				throw new Error(`Unexpected call ${source}`);
			},
		);
		await expect(capture(`comment ${ITEM} Note`, fixture.ctx)).rejects.toThrow(
			`${ITEM} is an epic, and epic comments take no --idempotency-key: nothing was posted.`,
		);
		expect(
			fixture.sources.filter((source) =>
				source.startsWith("work.add_work_case_comment("),
			),
		).toEqual([]);
	});

	test.each([
		{
			failure: "posting the active executor's progress as independent evidence",
			ownAttempt: true,
			stance: undefined,
		},
		{
			failure: "passing another executor's evidence off as progress",
			ownAttempt: false,
			stance: "corroborates",
		},
		{
			failure: "hiding explicitly contradictory evidence in a progress comment",
			ownAttempt: true,
			stance: "contradicts",
		},
	])("avoids $failure", async ({ ownAttempt, stance }) => {
		const evidenceRef = "https://example.com/report";
		const fixture = makeContext(
			{ evidence: evidenceRef, contradicts: stance === "contradicts" },
			undefined,
			(source) =>
				source.startsWith("work.list_work_attempt_cli_rows(")
					? {
							data: [
								attemptRow({
									externalSessionKey: ownAttempt ? SESSION : "codex:other",
									expiresAt: "2026-10-07T12:05:00Z",
								}),
							],
							nextCursor: null,
						}
					: { id: commentId },
			{ json: false, authSource: "external-agent:fixture" },
		);
		const result = await capture(`comment ${ITEM} Test results`, fixture.ctx);
		expect(result.code).toBe(0);
		const writes = fixture.nativeCalls.filter(
			({ name }) => name === "configured_work__add_work_item_comment",
		);
		expect(writes.map(({ args }) => args)).toEqual([
			{
				id: ITEM,
				body: stance
					? "Test results"
					: `Test results\n\nEvidence: ${evidenceRef}`,
				metadata: expect.objectContaining({ agentSession: SESSION }),
				...(stance ? { observation: { evidenceRef, stance } } : {}),
			},
		]);
		if (!stance) {
			expect(result.out).toEqual([
				`Posted a progress comment with the evidence link on ${ITEM}.`,
			]);
		}
	});

	test.each([
		[
			"New text",
			{ editComment: commentId, deleteComment: commentId },
			"Choose either",
		],
		["", { editComment: commentId }, "Usage:"],
		["Unexpected text", { deleteComment: commentId }, "Usage:"],
		[
			"Evidence",
			{ evidence: "https://example.com/evidence", idempotencyKey: "k" },
			"--evidence and --idempotency-key cannot be used together.",
		],
	])(
		"rejects an invalid comment mutation (%s, %j)",
		async (body, work, message) => {
			const { ctx, nativeCalls } = makeContext(work);
			await expect(
				runWork(`comment ${ITEM.slice(0, 8)} ${body}`, ctx),
			).rejects.toThrow(message);
			expect(nativeCalls).toEqual([]);
		},
	);
});

test("work list ends with readiness reason counts for accepted Work", async () => {
	const readinessCounts = {
		ready: 1,
		notReady: 3,
		notReadyByReason: { not_before: 2, evaluation_required: 1 },
		truncated: false,
	};
	const { ctx } = makeContext(
		{ disposition: "accepted", limit: 1 },
		undefined,
		(source) => ({
			view: "board",
			data: [boardRow()],
			pagination: { limit: 1, offset: 0, total: 4, hasMore: true },
			...(source.includes('"includeReadinessReasons":true')
				? { readinessCounts }
				: {}),
		}),
		{ json: false },
	);
	const { code, out } = await capture("list", ctx);
	expect(code).toBe(0);
	expect(out.at(-1)?.replace(/\s+/g, " ")).toBe(
		"Readiness: 1 ready, 3 not ready of 4 accepted. Not-ready reasons: 2 not before, 1 evaluation required.",
	);
	const json = await capture("list", { ...ctx, json: true });
	expect(JSON.parse(json.out.join("\n")).readinessCounts).toEqual(
		readinessCounts,
	);
});

test("work list does not hide why blocked items cannot start", async () => {
	const dependency = "77777777-7777-4777-8777-777777777777";
	const row = (state: string, reason: string, waitingFor?: string) =>
		boardRow({ readiness: { state, ready: false, reason, waitingFor } });
	const { ctx } = makeContext({ readiness: "not-ready" }, undefined, () => ({
		view: "board",
		data: [
			row("dependencies_blocked", `Blocked by ${dependency}`),
			row(
				"not_before",
				"Waits for its start date, 2026-12-20T00:00:00.000Z. No runner starts it earlier.",
			),
			row("capability_blocked", "Missing capability gh:push"),
			row(
				"evaluation_required",
				"Waiting on a person's answer to an open request",
			),
			row("evaluation_required", "Please provide the receipt", "person"),
			row("not_before", "Please provide the receipt", "agent"),
			row(
				"evaluation_required",
				"Attempt retry limit (3) exhausted; the owner must grant one.",
			),
			row(
				"landed_verifying",
				`Landed, verifying. Waiting for its independent Check ${dependency}.`,
			),
		],
		pagination: { limit: 20, offset: 0, total: 8, hasMore: false },
	}));
	const { out } = await capture("list", ctx);
	expect(
		JSON.parse(out[0]!).data.map((item: { waiting: string }) => item.waiting),
	).toEqual([
		`dependency ${dependency}`,
		"start date 2026-12-20T00:00:00.000Z",
		"capability gh:push",
		"person's answer",
		"person's answer",
		"agent's answer",
		"failure limit",
		`check ${dependency}`,
	]);
});

test("work list rejects a mistyped --disposition before contacting the gateway", async () => {
	const fixture = makeContext({ disposition: "acepted" }, undefined, () => {
		throw new Error("gateway must not be called");
	});
	await expect(capture("list", fixture.ctx)).rejects.toThrow(
		'work list --disposition must be one of proposed|accepted|completed|cancelled, got "acepted"',
	);
	expect(fixture.sources).toEqual([]);
});

describe("work create", () => {
	const epic = "44444444-4444-4444-8444-444444444444";
	const project = "55555555-5555-4555-8555-555555555555";

	test("rejects --expires without --class before looking up an epic", async () => {
		const { ctx, nativeCalls } = makeContext({ epic, project, expires: "72h" });
		await expect(capture("create x", ctx)).rejects.toThrow(
			"--expires requires --class",
		);
		expect(nativeCalls).toEqual([]);
	});

	test("does not create an item when the epic lookup fails", async () => {
		const fixture = makeContext({ epic, project }, undefined, () => {
			throw new Error("Epic not found");
		});
		expect((await capture("create Fix", fixture.ctx)).code).toBe(
			WORK_EXIT_FAIL,
		);
		expect(fixture.sources).toEqual([
			`work.get_work_case({"caseId":"${epic}","itemLimit":1})`,
		]);
	});

	test("work create prevents a wrong-project item and gives an attachment retry after a partial create", async () => {
		const fixture = makeContext({ epic }, undefined, (source) => {
			if (source.startsWith("work.get_work_case("))
				return { workCase: { id: epic, projectId: project } };
			if (source.startsWith("work.attach_work_case_item("))
				throw new Error("Connection closed after execution");
			return { id: ITEM };
		});
		const result = await capture("create Fix", fixture.ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(fixture.sources[1]).toContain(`"projectId":"${project}"`);
		const { error } = JSON.parse(result.out[0]!);
		expect(error.message).toContain(`Created Work Item ${ITEM}`);
		expect(error.message).toContain(
			`tedix work epic-attach ${epic} --input '{"workItemId":"${ITEM}"}'`,
		);
	});
});

describe("canonical work lifecycle", () => {
	test.each([
		["cancel", ["--reason", "   "], `work.cancel_work_items({"id":"${ITEM}"})`],
		[
			"duplicate",
			["--of", ATTEMPT, "--reason", " dup "],
			`work.mark_work_item_duplicate({"id":"${ITEM}","duplicateOfWorkItemId":"${ATTEMPT}","reason":"dup"})`,
		],
	])(
		"work %s normalizes the reason before writing",
		async (command, flags, call) => {
			const { options } = parseOptions(["work", command, ITEM, ...flags]);
			const { ctx, sources } = makeContext({
				of: options.workOf,
				reason: options.workReason,
			});
			expect((await capture(`${command} ${ITEM}`, ctx)).code).toBe(0);
			expect(sources).toEqual([call]);
		},
	);

	test.each([
		["bogus", undefined, "work settle requires --outcome succeeded|"],
		[
			"succeeded",
			'{"complete":true}',
			"--input complete must contain a positive integer expectedWorkItemVersion",
		],
	])(
		"settle rejects invalid flags before looking up a short ID (%s, %s)",
		async (outcome, input, message) => {
			const { ctx, nativeCalls } = makeContext({ outcome, input });

			await expect(runWork("settle 11111111", ctx)).rejects.toThrow(message);
			expect(nativeCalls).toEqual([]);
		},
	);

	test("heartbeat, evidence, and settlement preserve the fence established by start", async () => {
		const { ctx, sources, attemptStore } = makeContext({
			claimKey: "tests",
			evidenceKind: "test_report",
			evidence: "artifact://tests",
			evidenceMediaType: "application/json",
			evidenceLabel: "CLI tests",
			evidenceMetadata: '{"suite":"cli"}',
			outcome: "succeeded",
		});
		expect((await capture(`start ${ITEM}`, ctx)).code).toBe(0);
		const [start, ...unexpectedCalls] = sources.splice(0);
		expect(start).toContain("work.start_work_attempt");
		expect(unexpectedCalls).toEqual([]);
		expect(attemptStore.get(ATTEMPT_KEY)).toBe(ATTEMPT);
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(0);
		ctx.work.input = JSON.stringify({ attemptId: "another-attempt" });
		expect((await capture(`submit-evidence ${ITEM}`, ctx)).code).toBe(2);
		expect(sources).toHaveLength(1);
		expect(attemptStore.get(ATTEMPT_KEY)).toBe(ATTEMPT);
		ctx.work.input = JSON.stringify({ attemptId: ATTEMPT });
		expect((await capture(`submit-evidence ${ITEM}`, ctx)).code).toBe(0);
		ctx.work.input = JSON.stringify({
			complete: { expectedWorkItemVersion: 2 },
			metadata: { dispatchVersion: 2 },
		});
		expect((await capture(`settle ${ITEM}`, ctx)).code).toBe(0);
		expect(sources[0]).toContain("work.heartbeat_work_attempt");
		expect(sources[1]).toContain("work.submit_work_evidence");
		expect(sources[2]).toContain("work.settle_work_attempt");
		expect(sources[2]).toContain('"complete":{"expectedWorkItemVersion":2}');
		expect(sources[2]).toContain('"dispatchVersion":2');
		for (const source of sources)
			expect(source).toContain(`"attemptId":"${ATTEMPT}"`);
	});
	test("a session's own transcript is counted once across the Attempts it holds", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-session-usage-"));
		const previousClaudeDir = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = configDir;
		const nativeId = "44444444-4444-4444-8444-444444444444";
		const otherAttempt = "55555555-5555-4555-8555-555555555555";
		const project = join(configDir, "projects", "-fictional-repo");
		const at = (seconds: number) =>
			new Date(Date.now() + seconds * 1000).toISOString();
		const request = (id: string, seconds: number) =>
			`${JSON.stringify({
				type: "assistant",
				sessionId: nativeId,
				uuid: id,
				timestamp: at(seconds),
				message: {
					id,
					role: "assistant",
					model: "claude-example",
					content: [],
					usage: { input_tokens: 10, output_tokens: 5 },
				},
			})}\n`;
		mkdirSync(join(project, nativeId, "subagents"), { recursive: true });
		// One request before either Attempt, then six while both are held.
		writeFileSync(
			join(project, `${nativeId}.jsonl`),
			[-120, -50, -40, -30, -20].map((s) => request(`m${s}`, s)).join(""),
		);
		writeFileSync(
			join(project, nativeId, "subagents", "agent-a.jsonl"),
			[-35, -25].map((s) => request(`a${s}`, s)).join(""),
		);
		const session = `claude-code:${nativeId}`;
		const hold = (attemptId: string) =>
			makeContext({ session, outcome: "succeeded" }, undefined, (source) =>
				source.includes("start_work_attempt")
					? {
							attempt: {
								id: attemptId,
								externalSessionKey: session,
								startedAt: at(-60),
								expiresAt: at(300),
							},
						}
					: { id: ITEM, expiresAt: at(300) },
			);
		const input = (source: string, key: string) =>
			Number(
				new RegExp(`"${key}":.*?"usage":\\{"input":(\\d+)`).exec(source)?.[1],
			);
		try {
			const first = hold(ATTEMPT);
			const second = hold(otherAttempt);
			for (const { ctx } of [first, second])
				expect((await capture(`start ${ITEM}`, ctx)).code).toBe(0);
			expect((await capture(`heartbeat ${ITEM}`, first.ctx)).code).toBe(0);
			const renewed = input(first.sources.at(-1)!, "runnerSample");
			for (const { ctx } of [first, second])
				expect((await capture(`settle ${ITEM}`, ctx)).code).toBe(0);
			const settled = [first, second].map(({ sources }) =>
				input(sources.at(-1)!, "runnerTelemetry"),
			);
			expect(renewed).toBe(settled[0]!);
			expect(settled[0]).toBeGreaterThan(0);
			expect(settled[1]).toBeGreaterThan(0);
			expect(settled[0]! + settled[1]!).toBe(60);
		} finally {
			if (previousClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = previousClaudeDir;
			rmSync(configDir, { recursive: true, force: true });
		}
	});
	test("a rejected heartbeat stops the watch and later hooks cannot resend it", async () => {
		const { ctx, sources } = makeContext({ watch: 60 }, ATTEMPT, () => ({
			ok: false,
			error: "MCP tool error: CONFLICT",
		}));
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(WORK_EXIT_FAIL);
		delete ctx.work.watch;
		expect((await capture(`heartbeat ${ITEM}`, ctx)).code).toBe(WORK_EXIT_FAIL);
		expect(sources).toHaveLength(1);
	});

	test("a conflicting evidence submission drops the cached Attempt so the next call sends nothing", async () => {
		const { ctx, sources, attemptStore } = makeContext(
			{
				claimKey: "tests",
				evidenceKind: "test_report",
				evidence: "artifact://tests",
			},
			ATTEMPT,
			() => ({ code: "STALE_ATTEMPT", status: 409, message: "taken over" }),
		);
		expect((await capture(`submit-evidence ${ITEM}`, ctx)).code).toBe(
			WORK_EXIT_FAIL,
		);
		expect(attemptStore.get(ATTEMPT_KEY)).toBeNull();
		const next = await capture(`submit-evidence ${ITEM}`, ctx);
		expect(next.code).toBe(WORK_EXIT_FAIL);
		expect(next.out.join("\n")).toContain("ATTEMPT_NOT_CACHED");
		expect(sources).toHaveLength(1);
	});

	test("repeated stale settlement responses remain failures, never local success", async () => {
		const { ctx, sources } = makeContext(
			{ outcome: "succeeded" },
			ATTEMPT,
			() => ({ code: "STALE_ATTEMPT", status: 409, message: "lease expired" }),
		);
		for (let retry = 0; retry < 2; retry++)
			expect((await capture(`settle ${ITEM}`, ctx)).code).toBe(WORK_EXIT_FAIL);
		expect(sources).toHaveLength(2);
	});

	test("a refused parent change identifies the action and Work Item on stderr", async () => {
		const { ctx } = makeContext(
			{},
			undefined,
			() => ({ code: "FORBIDDEN", status: 403, message: "board said no" }),
			{ json: false },
		);
		const result = await capture(`parent ${ITEM} none`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(result.err[0]).toContain(
			`Could not set the parent of ${ITEM}: board said no`,
		);
	});

	test("rejects a mutation that uses --as to act under another identity", async () => {
		const { ctx, sources } = makeContext({ as: "research-lead" });
		await expect(runWork(`start ${ITEM}`, ctx)).rejects.toThrow(
			"--as selects a read-only tedi namespace",
		);
		expect(sources).toHaveLength(0);
	});

	test("rejects a malformed events --cursor before any call", async () => {
		const { ctx, nativeCalls } = makeContext({ cursor: "abc" });
		await expect(runWork(`events ${ITEM}`, ctx)).rejects.toThrow(
			"work events --cursor requires a non-negative sequence number",
		);
		expect(nativeCalls).toHaveLength(0);
	});

	test("rejects an unknown unrelate --kind before any call", async () => {
		const { ctx, sources } = makeContext({ kind: "blcoks" });
		await expect(runWork(`unrelate ${ITEM} ${ATTEMPT}`, ctx)).rejects.toThrow(
			"--kind <blocks|supersedes|duplicates|references>",
		);
		expect(sources).toHaveLength(0);
	});

	test("unrelate reports a relation that did not exist and exits non-zero", async () => {
		const { ctx } = makeContext(
			{ kind: "blocks" },
			undefined,
			() => ({ removed: false }),
			{ json: false },
		);
		const result = await capture(`unrelate ${ITEM} ${ATTEMPT}`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(result.err.join("\n")).toContain(
			`No blocks relation from ${ITEM} to ${ATTEMPT}`,
		);
		expect(result.out.join("\n")).not.toContain("Removed");
	});

	test("work priority names the positional level, not --priority", async () => {
		const { ctx, sources } = makeContext({});
		await expect(runWork(`priority ${ITEM} hgh`, ctx)).rejects.toThrow(
			'work priority level must be one of low|normal|high|urgent, got "hgh"',
		);
		expect(sources).toHaveLength(0);
	});

	test.each([
		["find foo", { parent: ITEM }, "work find does not take --parent"],
		[
			`accept ${ITEM}`,
			{ expectedVersion: "3" },
			"--expected-work-item-version is only valid with",
		],
	])(
		"rejects a flag the verb would ignore: %s",
		async (args, work, message) => {
			const { ctx, nativeCalls } = makeContext(work);
			await expect(runWork(args, ctx)).rejects.toThrow(message);
			expect(nativeCalls).toEqual([]);
		},
	);

	test("work parent sends --expected-work-item-version", async () => {
		const { ctx, sources } = makeContext({ expectedVersion: "3" });
		const result = await capture(`parent ${ITEM} none`, ctx);
		expect(result.code).toBe(0);
		expect(sources[0]).toContain('"expectedWorkItemVersion":3');
	});
});

describe("canonical board errors and credentials", () => {
	test("work start reports an unknown item in one line and keeps runner logs", async () => {
		const component = process.env.TEDIX_CLI_COMPONENT;
		const run = () => {
			const { ctx } = makeContext(
				{},
				undefined,
				() => ({
					code: "NOT_FOUND",
					status: 404,
					message: "Work Item not found",
				}),
				{ json: false },
			);
			return capture(`start ${ITEM}`, ctx);
		};
		const refusal =
			"That Work Item was not found, so run `tedix work list` to find its ID.";
		try {
			delete process.env.TEDIX_CLI_COMPONENT;
			expect(await run()).toMatchObject({
				code: WORK_EXIT_FAIL,
				out: [],
				err: [refusal],
			});
			process.env.TEDIX_CLI_COMPONENT = "dispatcher";
			const result = await run();
			expect(result.code).toBe(WORK_EXIT_FAIL);
			expect(
				result.err.map((line) =>
					line === refusal ? line : JSON.parse(line).event,
				),
			).toEqual(["read-budget", "read-succeeded", refusal]);
		} finally {
			if (component === undefined) delete process.env.TEDIX_CLI_COMPONENT;
			else process.env.TEDIX_CLI_COMPONENT = component;
		}
	});

	test("strips terminal control characters from Work failure stderr", () => {
		const { ctx } = makeContext({}, undefined, undefined, { json: false });
		const details = spyOn(workError, "workErrorDetails").mockReturnValue({
			reason: "\u001b[31mCONFLICT\u001b[0m",
			message: "Work changed",
			nextCommands: ["\u001b[1mtedix work get item\u001b[0m"],
			hint: "\u001b[1mRe-read the Work item\u001b[0m",
		});
		const stderr = spyOn(console, "error").mockImplementation(() => {});
		try {
			const code = fail(
				ctx,
				{
					code: "CONFLICT",
					message: "Work changed",
					data: {
						currentWorkItemVersion: 9,
						changes: [
							{
								eventType: "\u001b[31mwork.specification_updated\u001b[0m",
								changedFields: ["\u0007description"],
							},
						],
					},
				},
				"\u001b[2JWork changed",
			);
			expect(code).toBe(WORK_EXIT_FAIL);
			expect(stderr.mock.calls).toEqual([
				["[CONFLICT] Work changed"],
				[
					"Current Work version: 9; changes: work.specification_updated (description)",
				],
				["Next: tedix work get item"],
				["Hint: Re-read the Work item"],
			]);
		} finally {
			stderr.mockRestore();
			details.mockRestore();
		}
	});

	test("--json prints one failure shape on stdout for a bad flag and a server rejection", async () => {
		const argv = ["work", "find", "foo", "--limit", "500", "--json"];
		const local = makeContext({ limit: 500 });
		const thrown = await runWork("find foo", local.ctx).catch(
			(error: unknown) => error,
		);
		if (!(thrown instanceof Error)) throw new Error("Expected a usage error");
		expect(local.nativeCalls).toEqual([]);
		const localOut: string[] = [];
		const localErr: string[] = [];
		printCliError(argv, thrown.message, thrown, {
			log: (text: string) => localOut.push(text),
			error: (text: string) => localErr.push(text),
		});

		const server = makeContext({}, undefined, () => ({
			code: "FORBIDDEN",
			status: 403,
			message: "Not allowed",
		}));
		const rejected = await capture("find foo", server.ctx);

		expect(localErr).toEqual([]);
		expect(rejected.err).toEqual([]);
		const localJson = JSON.parse(localOut.join("\n"));
		const serverJson = JSON.parse(rejected.out.join("\n"));
		expect(localJson.error.message).toBe(
			"work find --limit requires an integer from 1 to 100",
		);
		expect(localJson.error.reason).toBe(localJson.reason);
		expect(serverJson.error).toMatchObject({
			message: "Not allowed",
			reason: "FORBIDDEN",
		});
		expect(serverJson.error.reason).toBe(serverJson.reason);
		expect(Object.keys(localJson).sort()).toEqual(
			Object.keys(serverJson).sort(),
		);
		expect(rejected.code).toBe(WORK_EXIT_FAIL);
	});

	test("a start conflict for a six-character prefix suggests readiness for the full Work ID", async () => {
		const { ctx } = makeContext({}, undefined, (source) =>
			source.startsWith("work.list_work_item_cli_rows(")
				? resolvedItem
				: { code: "CONFLICT", status: 409, message: "Work is already running" },
		);
		const result = await capture(`start ${ITEM.slice(0, 6)}`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			reason: "CONFLICT",
			nextCommands: expect.arrayContaining([`tedix work readiness ${ITEM}`]),
		});
	});

	test("rejects an unsafe expected version before resolving a short Work ID", async () => {
		const { ctx, nativeCalls } = makeContext({
			expectedVersion: "999999999999999999999",
		});
		await expect(runWork(`edit ${ITEM.slice(0, 8)}`, ctx)).rejects.toThrow(
			"--expected-work-item-version must be a positive integer",
		);
		expect(nativeCalls).toEqual([]);
	});

	test("does not retry a stale specification write or hide the changes needed to recover", async () => {
		const currentVersion = 9;
		const { ctx, sources } = makeContext(
			{ title: "Updated title", expectedVersion: String(currentVersion) },
			undefined,
			() => ({
				code: "CONFLICT",
				status: 409,
				message: "Work changed before update",
				data: {
					expectedWorkItemVersion: 8,
					currentWorkItemVersion: currentVersion,
					changes: [
						{
							workItemVersion: currentVersion,
							eventType: "work.specification_updated",
							changedFields: ["description"],
						},
					],
					changesTruncated: false,
				},
			}),
		);
		const result = await capture(`edit ${ITEM}`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(sources).toHaveLength(1);
		expect(sources[0]).toContain(`"expectedWorkItemVersion":${currentVersion}`);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			error: {
				data: {
					currentWorkItemVersion: currentVersion,
					changes: [{ changedFields: ["description"] }],
				},
			},
			nextCommands: [`tedix work get ${ITEM}`],
			hint: expect.stringContaining(
				`--expected-work-item-version ${currentVersion}`,
			),
		});
	});

	test("refuses owner OAuth attribution from a detected coding harness", async () => {
		const { ctx, sources } = makeContext({}, undefined, undefined, {
			authSource: "stored-login:tedix",
		});
		const result = await capture(`trailers ${ITEM}`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			error: { code: "EXTERNAL_AGENT_IDENTITY_REQUIRED" },
		});
		expect(sources).toHaveLength(0);
	});
});

/** Exercise the command dispatcher through the real modern JSON-RPC transport. */
function modernContext(
	work: WorkOptions = {},
	response?: (source: string) => unknown,
) {
	const fixture = makeContext(work, ATTEMPT, response);
	const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
	const fetch: NonNullable<TedixHomeClientOptions["fetch"]> = async (
		_url,
		init,
	) => {
		const request = JSON.parse(String(init?.body));
		const result =
			request.method === "server/discover"
				? { supportedVersions: ["2026-07-28"], capabilities: {} }
				: {
						resultType: "complete",
						content: [],
						structuredContent: await invoke(
							request.params.name,
							request.params.arguments,
							{},
						),
					};
		return Response.json({ jsonrpc: "2.0", id: request.id, result });
	};
	const headers = { Authorization: "Bearer fictional-fixture" };
	const client = new TedixHomeClient({
		url: fixture.ctx.mcpUrl!,
		headers,
		timeoutMs: 60_000,
		fetch,
	});
	fixture.ctx.client = client;
	return {
		...fixture,
		client,
		lane: {
			auth: async () => ({
				headers,
				mcpUrl: fixture.ctx.mcpUrl,
				source: "external-agent:fixture",
			}),
			fetch,
		},
	};
}

const laneReceipt = {
	itemId: ITEM,
	attemptId: ATTEMPT,
	session: SESSION,
	executorKey: "fixture-agent",
};

describe("native Work transport", () => {
	test("lane heartbeat requires both scope selectors", () => {
		expect(() => createLaneHeartbeat(["--organization", "x"])).toThrow(
			"Missing --workspace",
		);
		expect(() => createLaneHeartbeat(["--workspace", "x"])).toThrow(
			"Missing --organization",
		);
	});

	test("a late heartbeat reply cannot exhaust the confirmed lease or delay the next renewal", async () => {
		const start = Date.now();
		let now = start;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const calls: { source: string; at: number }[] = [];
		const fixture = modernContext({}, (source) => {
			calls.push({ source, at: now - start });
			const expiresAt = new Date(now + 300_000).toISOString();
			now += calls.length === 1 ? 12_001 : 3_000;
			return { expiresAt };
		});
		const heartbeat = createLaneHeartbeat(
			["--workspace", "heartbeat-test", "--organization", TEST_ORG],
			fixture.lane,
		);
		const waits: number[] = [];
		const { promise: scheduled, resolve: onScheduled } =
			Promise.withResolvers();
		const watch = createLeaseWatch(
			heartbeat,
			async () => undefined,
			() => false,
			{
				now: () => now,
				wait: (ms) => {
					waits.push(ms);
					if (waits.length === 3) {
						onScheduled(undefined);
						return new Promise<void>(() => {});
					}
					now += ms;
					return Promise.resolve();
				},
			},
		);
		const events: string[] = [];
		const watcher = watch(
			{ receipt: laneReceipt, expiry: start + 36_000, spawned: true },
			(event) => events.push(event.kind === "log" ? event.event : event.kind),
		);
		try {
			await scheduled;
			const source = `work.heartbeat_work_attempt(${JSON.stringify({ id: ITEM, attemptId: ATTEMPT })})`;
			expect(calls).toEqual([
				{ source, at: 12_000 },
				{ source, at: 26_001 },
			]);
			expect(events).toEqual(["heartbeat-failed", "renewed"]);
			expect(waits).toEqual([12_000, 2_000, 97_000]);
		} finally {
			watcher.stop();
			clock.mockRestore();
			await fixture.client.close();
		}
	});

	test("a check-in reuses its tool lookup instead of repeating it past the catalog's five minutes", async () => {
		const start = Date.now();
		let now = start;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const fixture = modernContext({}, () => ({
			expiresAt: new Date(now + 300_000).toISOString(),
		}));
		const heartbeat = createLaneHeartbeat(
			["--workspace", "heartbeat-reuse", "--organization", TEST_ORG],
			fixture.lane,
		);
		try {
			await heartbeat(laneReceipt);
			now += 10 * 60_000;
			await heartbeat(laneReceipt);
			const names = fixture.nativeCalls.map((call) => call.name);
			// One lookup, and never a catalog search beside it.
			expect(names.filter((name) => name.startsWith("catalog_"))).toEqual([
				"catalog_describe",
			]);
			expect(
				names.filter((name) => name.includes("heartbeat_work_attempt")),
			).toHaveLength(2);
		} finally {
			clock.mockRestore();
			await fixture.client.close();
		}
	});

	test.each([
		{ phase: "after the agent spawns", spawned: true },
		{ phase: "before the agent spawns", spawned: false },
	])(
		"stale heartbeat stops renewal after a lost reply $phase",
		async ({ spawned }) => {
			const start = Date.now();
			let now = start;
			let calls = 0;
			const { promise, resolve } = Promise.withResolvers<string>();
			const watch = createLeaseWatch(
				async () => {
					if (++calls === 1) throw new Error("Heartbeat reply timed out");
					if (calls > 2)
						return { expiresAt: new Date(now + 60_000).toISOString() };
					if (!spawned) throw new Error("MCP tool error: CONFLICT");
					throw Object.assign(new Error("Attempt is no longer current"), {
						code: "CONFLICT",
						retryable: true,
					});
				},
				async () => ({
					id: ATTEMPT,
					externalSessionKey: SESSION,
					runtimeState: "running",
					expiresAt: new Date(start + 300_000).toISOString(),
				}),
				() => false,
				{
					now: () => now,
					wait: (ms) => {
						now += ms;
						return Promise.resolve();
					},
				},
			);
			const watcher = watch(
				{
					receipt: laneReceipt,
					expiry: start + 36_000,
					spawned,
				},
				(event) => {
					if (event.kind !== "log") resolve(event.kind);
				},
			);
			try {
				expect(await promise).toBe("lost");
				expect(calls).toBe(2);
			} finally {
				watcher.stop();
			}
		},
	);

	test.each([
		{
			failure: "replaying a confirmed step batch on the next flush",
			retryResponseMs: 19_000,
		},
		{
			failure: "dropping an unconfirmed step batch after the retry deadline",
			retryResponseMs: 21_000,
		},
	])("avoids $failure", async ({ retryResponseMs }) => {
		const initialTime = Date.now();
		let now = initialTime;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const calls: string[] = [];
		const fixture = modernContext({}, (source) => {
			calls.push(source);
			// The server accepted the append, but the reply arrived after its slice.
			now = initialTime + (calls.length === 1 ? 12_000 : retryResponseMs);
			return { accepted: 1, pending: [] };
		});
		const send = createLaneStepSender(
			["--workspace", `test-${retryResponseMs}`, "--organization", TEST_ORG],
			fixture.lane,
		);
		const logs: string[] = [];
		const steps = createRunStepLog({
			send: (batch, applied) => send(laneReceipt, batch, applied),
			onMessage: () => {},
			log: (event) => logs.push(event),
		});
		steps.add("message", "Completed a check");
		steps.applied(["44444444-4444-4444-8444-444444444444"]);
		try {
			const queued = steps.snapshot();
			const inBudget = retryResponseMs < 20_000;
			expect(await steps.flush()).toBe(inBudget);
			const payload = `work.append_work_attempt_steps(${JSON.stringify({
				id: ITEM,
				attemptId: ATTEMPT,
				...queued,
			})})`;
			expect(calls).toEqual([payload, payload]);
			expect(steps.snapshot()).toEqual(
				inBudget ? { steps: [], appliedMessageIds: [] } : queued,
			);
			expect(logs).toEqual(inBudget ? [] : ["run-steps-retrying"]);
		} finally {
			clock.mockRestore();
			await fixture.client.close();
		}
	});

	test("work epics does not silently drop results when the requested limit exceeds one page", async () => {
		const data = Array.from({ length: 125 }, (_, index) => ({ id: index }));
		const at = "2026-12-10T12:00:00Z";
		const cursor = { at, id: ITEM };
		const nextCursor = { at, id: ATTEMPT };
		const { ctx, sources } = makeContext(
			{ all: true, project: ITEM, limit: 125 },
			undefined,
			(source) =>
				source.includes('"cursor"')
					? { data: data.slice(100), nextCursor }
					: { data: data.slice(0, 100), nextCursor: cursor },
		);

		const result = await capture("epics", ctx);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.out.join("\n"))).toEqual({ data, nextCursor });
		expect(sources).toEqual([
			`work.list_work_cases(${JSON.stringify({ limit: 100, projectId: ITEM })})`,
			`work.list_work_cases(${JSON.stringify({ limit: 25, projectId: ITEM, cursor })})`,
		]);
	});

	test.each([
		["interaction-list", "list_work_interaction_cli_rows", 5],
		["readiness-projection", "list_work_queue_readiness", 50],
	])(
		"work %s warns on stderr when capping --limit",
		async (verb, tool, cap) => {
			const { ctx, sources } = makeContext({ limit: 100 }, undefined, () => ({
				data: [],
				nextCursor: null,
				hasMore: false,
				observedAt: "2026-12-15T00:00:00.000Z",
			}));
			const result = await capture(verb, ctx);
			expect(result.code).toBe(0);
			expect(result.err).toEqual([
				`work ${verb} returns at most ${cap} rows; using --limit ${cap} instead of 100.`,
			]);
			expect(sources).toEqual([`work.${tool}({"limit":${cap}})`]);
		},
	);

	test("structured verbs resolve a Work id prefix and admission-get needs no --input", async () => {
		const { ctx, sources } = makeContext({}, undefined, (source) =>
			source.startsWith("work.list_work_item_cli_rows(")
				? resolvedItem
				: { workItemId: ITEM },
		);
		const result = await capture("admission-get 11111111", ctx);
		expect(result.code).toBe(0);
		expect(sources).toEqual([
			`work.list_work_item_cli_rows(${JSON.stringify({ idPrefix: "11111111", limit: 2, view: "resolve" })})`,
			`work.get_work_admission_specification(${JSON.stringify({ id: ITEM })})`,
		]);
	});

	test("work show reports a failed prefix lookup as a server error", async () => {
		const error = {
			code: "FORBIDDEN",
			status: 403,
			message: "Work access denied",
			data: { rejectionCode: "work_read_denied" },
		};
		const { ctx, sources } = makeContext({}, undefined, () => error);

		const result = await capture("show 11111111", ctx);

		expect(result.code).toBe(2);
		expect(result.err).toEqual([]);
		expect(result.out).toHaveLength(1);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			reason: "work_read_denied",
			error: { ...error, reason: "work_read_denied" },
		});
		expect(sources).toEqual([
			`work.list_work_item_cli_rows(${JSON.stringify({ idPrefix: "11111111", limit: 2, view: "resolve" })})`,
		]);
	});

	test("refuses Work writes when the native gateway context or catalog cannot be trusted", async () => {
		for (const scenario of [
			"null",
			"force",
			"org",
			"anonymous",
			"catalog-endpoint",
		]) {
			const bootstrap = nativeBootstrapFixture();
			if (scenario === "force")
				bootstrap.nativeContext.nativeTransportAvailable = false;
			if (scenario === "org") bootstrap.nativeContext.organizationId = ITEM;
			if (scenario === "anonymous")
				bootstrap.nativeContext.actor.authType = "anonymous";
			if (scenario === "catalog-endpoint")
				bootstrap.nativeCatalog.search.endpoint = "workItems/create";
			const fixture = makeContext(
				{ doneWhen: "An exact result" },
				undefined,
				undefined,
				{
					bootstrap: () =>
						scenario === "null"
							? { ...bootstrap, nativeContext: null }
							: bootstrap,
				},
			);
			expect((await capture(`accept ${ITEM}`, fixture.ctx)).code).toBe(
				WORK_EXIT_FAIL,
			);
			expect(fixture.nativeCalls.map((c) => c.name)).toEqual(["get_info"]);
		}
	});
	test("a comment refused by the card-secret check names the problem without schema JSON", async () => {
		const fixture = makeContext({}, undefined, undefined, {
			json: false,
			authSource: "external-agent:fixture",
		});
		const result = await capture(
			`comment ${ITEM} token ghp_${"a".repeat(30)} ${"x".repeat(10_001)}`,
			fixture.ctx,
		);
		const text = [...result.out, ...result.err].join("\n");
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(text).toContain("input: That looks like a secret");
		expect(text).not.toContain('"code"');
		expect(fixture.sources).toEqual([]);
	});

	test.each([
		[
			"clusters",
			{ input: "{}" },
			"connection closed after execution",
			"plan_work_execution_clusters",
		],
		[`start ${ITEM}`, {}, "Native call deadline elapsed", "start_work_attempt"],
	])(
		"does not replay work %s after an ambiguous failure",
		async (args, work, message, tool) => {
			const fixture = modernContext(work, () => {
				throw new Error(message);
			});
			try {
				expect((await capture(args, fixture.ctx)).code).toBe(WORK_EXIT_FAIL);
				expect(fixture.sources.map((source) => source.split("(")[0])).toEqual([
					`work.${tool}`,
				]);
			} finally {
				await fixture.client.close();
			}
		},
	);
});

describe("work run command lifecycle", () => {
	function commandFixture(
		script: string,
		response?: (source: string) => unknown,
		externalSessionKey?: string,
	) {
		return makeContext(
			{ command: [process.execPath, "-e", script], note: "Command result" },
			undefined,
			(source) => {
				if (source.includes("start_work_attempt"))
					return {
						attempt: {
							id: ATTEMPT,
							expiresAt: new Date(Date.now() + 600).toISOString(),
							externalSessionKey,
						},
					};
				if (response) return response(source);
				if (source.includes("heartbeat_work_attempt"))
					return { expiresAt: new Date(Date.now() + 600).toISOString() };
				return { id: ITEM };
			},
		);
	}

	test("a failed command reports its exit code without completing Work", async () => {
		const fixture = commandFixture("process.exit(7)");
		const result = await capture(`run ${ITEM}`, fixture.ctx);
		expect(result.code).toBe(7);
		expect(JSON.parse(result.out.join("\n"))).toEqual({
			start: { attempt: { id: ATTEMPT, expiresAt: expect.any(String) } },
			settlement: { id: ITEM },
			exitCode: 7,
		});
	});

	test("work run renews and settles the started Attempt under a different server session key", async () => {
		const serverSession = "cli:server-session";
		const fixture = commandFixture(
			"await Bun.sleep(300)",
			undefined,
			serverSession,
		);
		const result = await capture(`run ${ITEM}`, fixture.ctx);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.out.join("\n"))).toMatchObject({
			completion: { id: ITEM },
			exitCode: 0,
		});
		for (const tool of ["heartbeat_work_attempt", "settle_work_attempt"]) {
			const call = fixture.sources.find((source) => source.includes(tool));
			expect(call).toContain(`"attemptId":"${ATTEMPT}"`);
		}
		expect(
			fixture.attemptStore.get({ ...ATTEMPT_KEY, agentSession: serverSession }),
		).toBeNull();
	});

	test("work run cannot settle or remove a replacement Attempt after the local cache changes", async () => {
		const fixture = commandFixture("await Bun.sleep(300)", (source) => {
			if (source.includes("heartbeat_work_attempt")) {
				fixture.attemptStore.set(ATTEMPT_KEY, "replacement");
				return { expiresAt: new Date(Date.now() + 600).toISOString() };
			}
			return { id: ITEM };
		});
		expect((await capture(`run ${ITEM}`, fixture.ctx)).code).toBe(0);
		const settlement = fixture.sources.find((source) =>
			source.includes("settle_work_attempt"),
		);
		expect(settlement).toContain(`"attemptId":"${ATTEMPT}"`);
		expect(fixture.attemptStore.get(ATTEMPT_KEY)).toBe("replacement");
	});

	test("a late heartbeat conflict prevents settlement and preserves a replacement Attempt", async () => {
		const fixture = commandFixture("await Bun.sleep(300)", async (source) => {
			if (!source.includes("heartbeat_work_attempt")) return { id: ITEM };
			fixture.attemptStore.set(ATTEMPT_KEY, "replacement");
			await Bun.sleep(250);
			return { code: "CONFLICT", status: 409, message: "stale attempt" };
		});
		expect((await capture(`run ${ITEM}`, fixture.ctx)).code).toBe(
			WORK_EXIT_FAIL,
		);
		expect(fixture.sources.join(" ")).not.toContain("settle_work_attempt");
		expect(fixture.attemptStore.get(ATTEMPT_KEY)).toBe("replacement");
	});

	test("a refused renewal stops the command without settling and reports lease loss in JSON", async () => {
		const directory = mkdtempSync(join(tmpdir(), "work-run-"));
		const marker = join(directory, "finished");
		try {
			const fixture = commandFixture(
				`await Bun.sleep(900); await Bun.write(${JSON.stringify(marker)}, 'done')`,
				() => ({
					code: "FORBIDDEN",
					status: 403,
					message: "lease refused",
				}),
			);
			const result = await capture(`run ${ITEM}`, fixture.ctx);
			expect(result.code).toBe(WORK_EXIT_FAIL);
			expect(JSON.parse(result.out.join("\n"))).toMatchObject({
				reason: "lease_lost",
				nextCommands: expect.arrayContaining([
					`tedix work context ${ITEM}`,
					`tedix work start ${ITEM}`,
				]),
			});
			await Bun.sleep(950);
			expect(() => readFileSync(marker)).toThrow();
			expect(fixture.sources.join(" ")).not.toContain("settle_work_attempt");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

test("a read refused for its shape fetches the current tool description and repeats once", async () => {
	let entry: NativeBootstrapEntry | undefined;
	let refuse = false;
	const { client, nativeCalls } = nativeClientFixture(() => {
		if (!refuse) return { workItem: { id: ITEM } };
		refuse = false;
		throw new Error("Input validation failed: unknown field");
	});
	const read = () => {
		const ctx = {
			...makeContext({}).ctx,
			client,
			bootstrapCache: {
				read: () => entry,
				write: (_key: string, next: NativeBootstrapEntry) => {
					entry = next;
				},
				forget: () => {
					entry = undefined;
				},
			},
		};
		return callConfiguredNativeTool(ctx, "work.get_work_items_by_id", {
			id: ITEM,
		});
	};
	await read();
	refuse = true;
	expect(await read()).toEqual({ workItem: { id: ITEM } });
	expect(nativeCalls.map(({ name }) => name)).toEqual([
		"get_info",
		"catalog_describe",
		"configured_work__get_work_items_by_id",
		"configured_work__get_work_items_by_id",
		"catalog_describe",
		"configured_work__get_work_items_by_id",
	]);
});
