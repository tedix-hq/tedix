import cliNativeEndpoints from "@tedix/api-contract/assets/cli-native-endpoints.v1.json";
import { WorkAttemptSchema } from "@tedix/api-contract/schemas/work-attempts";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDelegations, recordDelegation } from "./delegation-ledger";
import { TedixHomeClient } from "./home-client";
import type { TedixHomeClientOptions } from "./home-client-transport";
import { createLaneHeartbeat, createLaneStepSender } from "./lane-heartbeat";
import { latestLeaseAttempt } from "./lane-dispatch-calls";
import { createLeaseWatch } from "./lane-leases";
import { TEDIX_CONNECT_MCP_URL } from "./oauth-scope-selection";
import { createRunStepLog } from "./lane-steps";
import { parseOptions } from "./options";
import type { WorkAttemptKey, WorkAttemptStore } from "./work-attempt-store";
import { WORK_EXIT_FAIL } from "./work-identity";
import { WORK_NATIVE_ENDPOINTS } from "./work-native-endpoints";
import { runWork, type WorkContext, type WorkOptions } from "./work";
import * as workError from "./work-error";
import { contextBriefJson } from "./work-context-render";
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
const TEST_ORG = "99999999-9999-4999-8999-999999999999";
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
function boardRow(fields: Record<string, unknown>) {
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
function nativeDescriptorFixture(callable: string) {
	const tool = callable.slice(callable.indexOf(".") + 1);
	return {
		name: `configured_${callable.replace(".", "__")}`,
		toolRowId: `row-${tool}`,
		endpoint: WORK_NATIVE_ENDPOINTS[tool] ?? "unknown",
		eligible: true,
		authorized: true,
		schemaFreshness: {
			source: "orpc",
			sourceRef: WORK_NATIVE_ENDPOINTS[tool] ?? "unknown",
			sourceHash: "fixture-hash",
			syncedAt: "2026-10-07T12:00:00Z",
		},
	};
}
function nativeBootstrapFixture() {
	const catalog = (name: string, endpoint: string) => ({
		...nativeDescriptorFixture(name),
		name,
		endpoint,
		schemaFreshness: {
			source: "catalog",
			sourceRef: endpoint,
			sourceHash: "fixture-hash",
			syncedAt: "2026-10-07T12:00:00Z",
		},
	});
	return {
		nativeContext: {
			version: 1,
			surface: "mcp-gateway",
			appId: "fixture-app",
			appSlug: "fixture",
			organizationId: TEST_ORG,
			actor: { authType: "user" },
			nativeTransportAvailable: true,
		},
		nativeCatalog: {
			status: "usable",
			search: catalog("catalog_search", "catalog/search"),
			describe: catalog("catalog_describe", "catalog/describe"),
		},
	};
}

function makeContext(
	work: WorkOptions = {},
	activeAttempt?: string,
	respond?: (source: string) => unknown,
	settings: { json?: boolean; authSource?: string } = {},
) {
	const sources: string[] = [];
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
	const nativeCalls: Array<{
		name: string;
		args: Record<string, unknown>;
	}> = [];
	const descriptors = new Map<
		string,
		ReturnType<typeof nativeDescriptorFixture>
	>();
	const invoke = async (name: string, args: Record<string, unknown>) => {
		nativeCalls.push({ name, args });
		if (name === "get_info") return nativeBootstrapFixture();
		if (name === "catalog_search") {
			const callable = `${args.namespace}.${args.query}`;
			const descriptor = nativeDescriptorFixture(callable);
			descriptors.set(descriptor.name, descriptor);
			return {
				results: [
					{
						callable,
						authorized: true,
						native: descriptor,
						...(args.includeOutputSchema === true ? { outputSchema: {} } : {}),
					},
				],
			};
		}
		if (name === "catalog_describe") {
			const callable = String(args.callable);
			const native = nativeDescriptorFixture(callable);
			return {
				callable,
				authorized: true,
				native,
				schemaFreshness: native.schemaFreshness,
				parameters: { type: "object", additionalProperties: true },
				outputSchema: {},
			};
		}
		const descriptor = descriptors.get(name);
		if (!descriptor) throw new Error(`Unresolved native fixture tool ${name}`);
		const callable = name.slice("configured_".length).replace("__", ".");
		const source = `${callable}(${JSON.stringify(args)})`;
		sources.push(source);
		return respond
			? await respond(source)
			: source.includes("start_work_attempt")
				? { attempt: { id: ATTEMPT, externalSessionKey: SESSION } }
				: { id: ITEM };
	};
	const client = {
		callTool: invoke,
		callToolWithDestructiveApproval: (
			name: string,
			args: Record<string, unknown>,
		) => invoke(name, args),
		getTimeoutMs: () => 60_000,
	} as unknown as TedixHomeClient;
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
		const table = { json: false };
		const args = `${command} ${ITEM}`;
		const page = await capture(
			args,
			makeContext({ limit: 1 }, undefined, respond, table).ctx,
		);
		expect(page.err).toEqual([]);
		expect(page.code).toBe(0);
		const more = page.out.filter((line) => line.startsWith("More: "));
		const printedArg = command === "events" ? cursorArg : `'${cursorArg}'`;
		expect(more).toEqual([
			`More: tedix work ${args} --limit 1 --cursor ${printedArg}`,
		]);
		const { options } = parseOptions([
			"work",
			command,
			ITEM,
			"--limit",
			"1",
			"--cursor",
			cursorArg,
		]);
		const nextPage = await capture(
			args,
			makeContext(
				{ limit: options.limit, cursor: options.cursor },
				undefined,
				respond,
				table,
			).ctx,
		);
		expect(nextPage.err).toEqual([]);
		expect(nextPage.code).toBe(0);
		expect(nextPage.out.join("\n")).toContain(
			command === "events" ? "event-2" : secondId.slice(0, 8),
		);
		expect(nextPage.out.filter((line) => line.startsWith("More: "))).toEqual(
			[],
		);
		if (command === "evidence") {
			const compact = await capture(
				args,
				makeContext(
					{ limit: 1, cursor: `${at},${ATTEMPT}` },
					undefined,
					respond,
				).ctx,
			);
			expect(compact.code).toBe(0);
			expect(JSON.parse(compact.out.join("\n"))).toEqual({
				data: [second],
				nextCursor: null,
			});
		}
	},
);

test.each([
	{ verb: "context", mode: "full", input: { id: ITEM, detail: "full" } },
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
	{ commentCount: 45, expected: 45 },
	{ commentCount: undefined, expected: 20 },
])(
	"work context renders five recent comments out of $expected",
	async ({ commentCount, expected }) => {
		const comments = Array.from({ length: 20 }, (_, i) => ({
			id: `comment-${i + 1}`,
			body: `Comment ${i + 1}`,
		}));
		const respond = (source: string) => {
			if (source.startsWith("work.get_work_items_by_id("))
				return { workItem: { id: ITEM }, comments, commentCount };
			return {};
		};

		const json = await capture(
			`context ${ITEM}`,
			makeContext({}, undefined, respond).ctx,
		);
		expect(json.code).toBe(0);
		expect(JSON.parse(json.out.join("\n"))).toMatchObject({
			commentCount: expected,
			recentComments: comments.slice(-5),
		});

		const terminal = await capture(
			`context ${ITEM}`,
			makeContext({}, undefined, respond, { json: false }).ctx,
		);
		expect(terminal.code).toBe(0);
		expect(terminal.out).toContain(`\nRecent comments (5 of ${expected}):`);
	},
);

test("work context --json brief carries version, parent, executor, start and deadline", () => {
	const brief = contextBriefJson({
		workItem: {
			id: ITEM,
			version: 7,
			parentWorkItemId: ATTEMPT,
			executorType: "external_agent",
			executorId: "fixture-agent",
			startAt: "2026-10-07T12:00:00.000Z",
			deadline: "2026-10-08T12:00:00.000Z",
		},
	}) as Record<string, unknown>;
	expect(brief).toMatchObject({
		version: 7,
		parentWorkItemId: ATTEMPT,
		executorType: "external_agent",
		executorId: "fixture-agent",
		startAt: "2026-10-07T12:00:00.000Z",
		deadline: "2026-10-08T12:00:00.000Z",
	});
	expect(contextBriefJson({ workItem: { id: ITEM } })).toMatchObject({
		version: null,
		parentWorkItemId: null,
		executorType: null,
		executorId: null,
		startAt: null,
		deadline: null,
	});
});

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

test.each(["completed", "cancelled"])(
	"work delegate --done clears an already-%s delegation without writing to the board",
	async (disposition) => {
		const detail = {
			workItem: {
				id: ITEM,
				disposition,
				metadata: { delegation: { leadSession: SESSION } },
			},
		};
		const { ctx, sources } = makeContext(
			{ done: ITEM },
			undefined,
			(source) => {
				if (source.startsWith("work.get_work_items_by_id(")) return detail;
				throw new Error(`Unexpected call ${source}`);
			},
		);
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
	},
);

test.each([
	[["not-before", ITEM, "5"], "work not-before requires"],
	[
		["list", "--changed-since", "December 1"],
		"work list --changed-since requires",
	],
	[["activity", "--since", "5"], "--since must be a duration"],
	[["not-before", ITEM, "2026-02-30"], "work not-before requires"],
	[
		["list", "--changed-until", "2026-02-30T00:30:00+02:00"],
		"work list --changed-until requires",
	],
	[
		["activity", "--since", "2026-12-01T09:00:00"],
		"--since must be a duration",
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
	["2026-12-01", "2026-12-01T00:00:00.000Z"],
	["2026-12-01T09:00:00Z", "2026-12-01T09:00:00.000Z"],
	["2028-02-29T00:30:00.123+02:00", "2028-02-28T22:30:00.123Z"],
	["clear", null],
])("work not-before accepts %s", async (input, startAt) => {
	const { ctx, sources } = makeContext();
	expect((await capture(`not-before ${ITEM} ${input}`, ctx)).code).toBe(0);
	expect(sources).toEqual([
		`work.update_work_item_specification(${JSON.stringify({ id: ITEM, startAt })})`,
	]);
});

test("work list normalizes both change filters to UTC", async () => {
	const { ctx, sources } = makeContext(
		{ changedSince: "2026-12-01", changedUntil: "2026-12-01T09:00:00Z" },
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

	const first = await list(10);
	expect(first.code).toBe(0);
	const firstPage = JSON.parse(first.out.join("\n"));
	expect(firstPage).toEqual({
		data: comments.slice(0, 10),
		total: 45,
		nextCursor: cursorFor(9),
	});
	const next = await list(10, JSON.stringify(firstPage.nextCursor));
	expect(next.code).toBe(0);
	expect(JSON.parse(next.out.join("\n"))).toEqual({
		data: comments.slice(10, 20),
		total: 45,
		nextCursor: cursorFor(19),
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
	expect(await run([...command, "--json"], base, first)).toEqual([
		JSON.stringify(first),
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
	const event = (id: string, minutesAgo: number) => ({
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
		createdAt: new Date(now - minutesAgo * 60_000).toISOString(),
	});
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
	for (const json of [true, false]) {
		let pagesRead = 0;
		const { ctx, sources } = makeContext(
			{ since: "1h" },
			undefined,
			() => {
				pagesRead++;
				if (pagesRead > 50) throw new Error("Read past the page cap");
				const id = `event-${pagesRead}`;
				return {
					events: [
						{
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
						},
					],
					truncated: true,
					nextCursor: { at: createdAt, id },
				};
			},
			{ json },
		);

		const result = await capture("activity", ctx);
		expect(result.code).toBe(0);
		expect(sources).toHaveLength(50);
		if (json) {
			const output = JSON.parse(result.out[0]!);
			expect(output.events.map((event: { id: string }) => event.id)).toEqual(
				Array.from({ length: 50 }, (_, index) => `event-${index + 1}`),
			);
			expect(output.truncated).toBe(true);
			expect(output.nextCursor).toEqual({ at: createdAt, id: "event-50" });
			expect(output.hint).toContain("narrower --since");
		} else {
			expect(result.out.at(-1)).toContain("narrower --since");
		}
	}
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
		failed: 1,
		rejected: 0,
		cancelled: 0,
		expired: 0,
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
		/^coding\s+codex\s+gpt\s+—\s+4\s+75%\s+75%\s+25%\s+\$3\.00\s+\$1\.00\s+2m 5s$/,
	);
});

test("work find reports when matches were cut at the limit", async () => {
	const rows = [boardRow({}), boardRow({})];
	const respond = (source: string) => {
		if (source.startsWith("work.list_work_item_cli_rows("))
			return {
				view: "resolve",
				data: rows,
				pagination: { limit: 2, offset: 0, total: 5, hasMore: true },
			};
		throw new Error(`Unexpected call ${source}`);
	};
	const json = await capture(
		"find orchard",
		makeContext({ limit: 2 }, undefined, respond).ctx,
	);
	expect(JSON.parse(json.out[0]!).pagination).toMatchObject({
		total: 5,
		hasMore: true,
	});
	const text = await capture(
		"find orchard",
		makeContext({ limit: 2 }, undefined, respond, { json: false }).ctx,
	);
	expect(text.out.join("\n")).toContain("Showing 2 of 5 matches");
});

describe("work help <verb>", () => {
	test("prints one verb's usage and suggests a near verb for a typo", async () => {
		const { ctx } = makeContext();
		const page = await capture("help comment", ctx);
		expect(page.code).toBe(0);
		expect(page.out[0]).toStartWith("Usage: tedix work comment");
		await expect(capture("help comit", ctx)).rejects.toThrow(
			"Did you mean comment",
		);
	});

	test("lists --mine --as in the full help", async () => {
		const { ctx } = makeContext();
		const page = await capture("help", ctx);
		expect(page.out.join("\n")).toContain("[--mine --as <tediSlug>]");
	});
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

	test("refuses ambiguous comment mutations and keyed comments that could discard evidence", async () => {
		const both = makeContext({
			editComment: commentId,
			deleteComment: commentId,
		});
		const edit = makeContext({ editComment: commentId });
		const remove = makeContext({ deleteComment: commentId });
		const keyed = makeContext({
			evidence: "https://example.com/evidence",
			idempotencyKey: "k",
		});
		await expect(
			capture(`comment ${ITEM.slice(0, 8)} x`, keyed.ctx),
		).rejects.toThrow(
			"--evidence and --idempotency-key cannot be used together.",
		);
		await expect(capture(`comment ${ITEM} New text`, both.ctx)).rejects.toThrow(
			"Choose either",
		);
		await expect(capture(`comment ${ITEM}`, edit.ctx)).rejects.toThrow(
			"Usage:",
		);
		await expect(
			capture(`comment ${ITEM} Unexpected text`, remove.ctx),
		).rejects.toThrow("Usage:");
		expect([
			...both.nativeCalls,
			...edit.nativeCalls,
			...remove.nativeCalls,
			...keyed.nativeCalls,
		]).toEqual([]);
	});
});

test("work list does not hide why blocked items cannot start", async () => {
	const dependency = "77777777-7777-4777-8777-777777777777";
	const row = (state: string, reason: string) =>
		boardRow({ readiness: { state, ready: false, reason } });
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
			row(
				"evaluation_required",
				"Attempt retry limit (3) exhausted; the owner must grant one.",
			),
			row(
				"landed_verifying",
				`Landed, verifying. Waiting for its independent Check ${dependency}.`,
			),
		],
		pagination: { limit: 20, offset: 0, total: 6, hasMore: false },
	}));
	const { out } = await capture("list", ctx);
	expect(
		JSON.parse(out[0]!).data.map((item: { waiting: string }) => item.waiting),
	).toEqual([
		`dependency ${dependency}`,
		"start date 2026-12-20T00:00:00.000Z",
		"capability gh:push",
		"person's answer",
		"failure limit",
		`check ${dependency}`,
	]);
});

test("work list --parent asks the board for that Work Item's direct children", async () => {
	const parent = "88888888-8888-4888-8888-888888888888";
	const { ctx, sources } = makeContext({ parent }, undefined, () => ({
		view: "board",
		data: [boardRow({})],
		pagination: { limit: 20, offset: 0, total: 1, hasMore: false },
	}));
	await capture("list", ctx);
	expect(sources).toHaveLength(1);
	expect(sources[0]).toContain(`"parentWorkItemId":"${parent}"`);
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
	test("cancel and duplicate omit blank reasons and trim padded reasons", async () => {
		for (const { command, flags, expectedCall } of [
			{
				command: "cancel",
				flags: ["--reason", "   "],
				expectedCall: `work.cancel_work_items(${JSON.stringify({ id: ITEM })})`,
			},
			{
				command: "duplicate",
				flags: ["--of", ATTEMPT, "--reason", "  "],
				expectedCall: `work.mark_work_item_duplicate(${JSON.stringify({
					id: ITEM,
					duplicateOfWorkItemId: ATTEMPT,
				})})`,
			},
			{
				command: "duplicate",
				flags: ["--of", ATTEMPT, "--reason", " dup "],
				expectedCall: `work.mark_work_item_duplicate(${JSON.stringify({
					id: ITEM,
					duplicateOfWorkItemId: ATTEMPT,
					reason: "dup",
				})})`,
			},
		]) {
			const { options } = parseOptions(["work", command, ITEM, ...flags]);
			const { ctx, sources } = makeContext({
				of: options.workOf,
				reason: options.workReason,
			});
			expect((await capture(`${command} ${ITEM}`, ctx)).code).toBe(0);
			expect(sources).toEqual([expectedCall]);
		}
	});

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

	test.each([
		["relate", `relate ${ITEM} ${ATTEMPT}`, { kind: "blocks" }, "relate"],
		["unrelate", `unrelate ${ITEM} ${ATTEMPT}`, { kind: "blocks" }, "unrelate"],
		["parent", `parent ${ITEM} none`, {}, "set the parent of"],
		[
			"comment edit",
			`comment ${ITEM} new text`,
			{ editComment: ATTEMPT },
			"edit comment on",
		],
		[
			"comment delete",
			`comment ${ITEM}`,
			{ deleteComment: ATTEMPT },
			"delete comment on",
		],
	])(
		"%s prefixes a board error with the action and Work Item id",
		async (_verb, args, work, action) => {
			const { ctx, sources } = makeContext(
				work,
				undefined,
				() => ({
					code: "FORBIDDEN",
					status: 403,
					message: "board said no",
				}),
				{ json: false },
			);
			const result = await capture(args, ctx);
			expect(result.code).toBe(WORK_EXIT_FAIL);
			expect(sources).toHaveLength(1);
			expect(result.err[0]).toMatch(
				new RegExp(`^\\[[^\\]]+\\] Could not ${action} ${ITEM}: board said no`),
			);
		},
	);

	test("exits 1 for a missing verb and 0 for help", async () => {
		const { ctx } = makeContext();
		expect((await capture("", ctx)).code).toBe(1);
		expect((await capture("help", ctx)).code).toBe(0);
	});

	test("rejects a mutation that uses --as to act under another identity", async () => {
		const { ctx, sources } = makeContext({ as: "research-lead" });
		await expect(runWork(`start ${ITEM}`, ctx)).rejects.toThrow(
			"--as selects a read-only tedi namespace",
		);
		expect(sources).toHaveLength(0);
	});

	test("rejects a malformed events --cursor before any call", async () => {
		const { ctx, sources, nativeCalls } = makeContext({ cursor: "abc" });
		await expect(runWork(`events ${ITEM}`, ctx)).rejects.toThrow(
			"work events --cursor requires a non-negative sequence number",
		);
		expect(sources).toHaveLength(0);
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
		const respond = () => ({ removed: false });
		const human = makeContext({ kind: "blocks" }, undefined, respond, {
			json: false,
		});
		const result = await capture(`unrelate ${ITEM} ${ATTEMPT}`, human.ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(result.err.join("\n")).toContain(
			`No blocks relation from ${ITEM} to ${ATTEMPT}`,
		);
		expect(result.out.join("\n")).not.toContain("Removed");

		const json = makeContext({ kind: "blocks" }, undefined, respond);
		const jsonResult = await capture(`unrelate ${ITEM} ${ATTEMPT}`, json.ctx);
		expect(jsonResult.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(jsonResult.out[0]!)).toEqual({ removed: false });
	});

	test("work priority names the positional level, not --priority", async () => {
		const { ctx, sources } = makeContext({});
		const error = await runWork(`priority ${ITEM} hgh`, ctx).catch(
			(thrown: unknown) => thrown as Error,
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).not.toContain("--priority");
		expect((error as Error).message).toContain("low|normal|high|urgent");
		expect((error as Error).message).toContain(
			'work priority level must be one of low|normal|high|urgent, got "hgh"',
		);
		expect((error as Error).message).toContain(
			"tedix work priority <id> <low|normal|high|urgent>",
		);
		expect(sources).toHaveLength(0);
	});

	test.each([
		["find foo", "work find --kind must be one of"],
		["list", "work list --kind must be one of"],
	])("names the verb in the %s --kind error", async (args, message) => {
		const { ctx, sources } = makeContext({ kind: "nope" });
		await expect(runWork(args, ctx)).rejects.toThrow(message);
		expect(sources).toHaveLength(0);
	});

	test.each([
		["find foo", { offset: "20" }, "--offset is only valid with work list"],
		["find foo", { mine: true }, "--mine is only valid with work list"],
		["find foo", { executor: "codex" }, "work find does not take --executor"],
		["find foo", { workClass: "hygiene" }, "work find does not take --class"],
		["find foo", { objective: ITEM }, "work find does not take --objective"],
		["find foo", { parent: ITEM }, "work find does not take --parent"],
		["find foo", { search: "bar" }, "work find does not take --search"],
		[`cancel ${ITEM}`, { noDeliver: true }, "--no-deliver is only valid with"],
		[`show ${ITEM}`, { via: "chat" }, "--via is only valid with work delegate"],
		[`show ${ITEM}`, { to: "x" }, "--to is only valid with work delegate"],
		[`show ${ITEM}`, { contradicts: true }, "--contradicts is only valid"],
		[`show ${ITEM}`, { taskDeadline: "x" }, "--task-deadline is only valid"],
		[
			"create T",
			{ kind: "coding", project: ITEM, descriptionFile: "x.md" },
			"--description-file is only valid with work edit",
		],
		[`accept ${ITEM}`, { title: "X" }, "--title is only valid with work edit"],
		[
			`accept ${ITEM}`,
			{ expectedVersion: "3" },
			"--expected-work-item-version is only valid with work edit, work pause and work parent",
		],
	])(
		"rejects a flag the verb would ignore: %s",
		async (args, work, message) => {
			const { ctx, sources } = makeContext(work);
			await expect(runWork(args, ctx)).rejects.toThrow(message);
			expect(sources).toHaveLength(0);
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
			(error: unknown) => error as Error,
		);
		expect(thrown).toBeInstanceOf(Error);
		expect(local.sources).toHaveLength(0);
		const localOut: string[] = [];
		const localErr: string[] = [];
		printCliError(argv, (thrown as Error).message, thrown, {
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
		expect(localOut).toHaveLength(1);
		expect(rejected.out).toHaveLength(1);
		const localJson = JSON.parse(localOut[0]!);
		const serverJson = JSON.parse(rejected.out[0]!);
		expect(localJson.error.message).toBe(
			"work find --limit requires an integer from 1 to 100",
		);
		expect(localJson.error.reason).toBe(localJson.reason);
		expect(serverJson.error.message).toBe("Not allowed");
		expect(serverJson.error.reason).toBe("FORBIDDEN");
		expect(serverJson.error.reason).toBe(serverJson.reason);
		for (const json of [localJson, serverJson])
			expect(Object.keys(json).sort()).toEqual([
				"error",
				"message",
				"nextCommands",
				"reason",
			]);
		expect(rejected.code).toBe(WORK_EXIT_FAIL);
	});

	test("a start conflict for a six-character prefix suggests readiness for the full Work ID", async () => {
		const { ctx } = makeContext({}, undefined, (source) =>
			source.startsWith("work.list_work_item_cli_rows(")
				? {
						view: "resolve",
						data: [boardRow({})],
						pagination: { limit: 2, offset: 0, total: 1, hasMore: false },
					}
				: { code: "CONFLICT", status: 409, message: "Work is already running" },
		);
		const result = await capture(`start ${ITEM.slice(0, 6)}`, ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		expect(JSON.parse(result.out[0]!)).toMatchObject({
			reason: "CONFLICT",
			nextCommands: expect.arrayContaining([`tedix work readiness ${ITEM}`]),
		});
	});

	test.each([[`pause ${ITEM.slice(0, 8)}`], [`edit ${ITEM.slice(0, 8)}`]])(
		"rejects a bad --expected-work-item-version before any board call: %s",
		async (args) => {
			for (const bad of ["abc", "999999999999999999999"]) {
				const { ctx, sources } = makeContext({ expectedVersion: bad }, ATTEMPT);
				await expect(runWork(args, ctx)).rejects.toThrow(
					"--expected-work-item-version must be a positive integer",
				);
				expect(sources).toHaveLength(0);
			}
		},
	);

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
				nextCommands: [`tedix work get ${ITEM}`],
				hint: expect.stringContaining(
					`--expected-work-item-version ${currentVersion}`,
				),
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
	const client = new TedixHomeClient({
		url: fixture.ctx.mcpUrl!,
		headers: { Authorization: "Bearer fictional-fixture" },
		timeoutMs: 60_000,
		fetch,
	});
	fixture.ctx.client = client;
	return { ...fixture, client, fetch };
}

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
			{
				auth: async () => ({
					headers: { Authorization: "Bearer fictional-fixture" },
					mcpUrl: fixture.ctx.mcpUrl,
					source: "external-agent:heartbeat-fixture",
				}),
				fetch: fixture.fetch,
			},
		);
		const waits: number[] = [];
		const receipt = {
			itemId: ITEM,
			attemptId: ATTEMPT,
			session: "codex:33333333-3333-4333-8333-000000000001",
			executorKey: "heartbeat-fixture",
		};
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
			{ receipt, expiry: start + 36_000, spawned: true },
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
			{
				auth: async () => ({
					headers: { Authorization: "Bearer fictional-fixture" },
					mcpUrl: fixture.ctx.mcpUrl,
					source: "external-agent:heartbeat-reuse",
				}),
				fetch: fixture.fetch,
			},
		);
		const receipt = {
			itemId: ITEM,
			attemptId: ATTEMPT,
			session: "codex:33333333-3333-4333-8333-000000000001",
			executorKey: "heartbeat-reuse",
		};
		try {
			await heartbeat(receipt);
			now += 10 * 60_000;
			await heartbeat(receipt);
			const names = fixture.nativeCalls.map((call) => call.name);
			expect(names.filter((name) => name === "catalog_search")).toHaveLength(1);
			expect(names.filter((name) => name === "catalog_describe")).toHaveLength(
				1,
			);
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
			const session = "codex:33333333-3333-4333-8333-000000000001";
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
					externalSessionKey: session,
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
					receipt: { itemId: ITEM, attemptId: ATTEMPT, session },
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
			{
				auth: async () => ({
					headers: { Authorization: "Bearer fictional-fixture" },
					mcpUrl: fixture.ctx.mcpUrl,
					source: "external-agent:step-fixture",
				}),
				fetch: fixture.fetch,
			},
		);
		const receipt = {
			itemId: ITEM,
			attemptId: ATTEMPT,
			session: "codex:33333333-3333-4333-8333-000000000001",
			executorKey: "step-fixture",
		};
		const logs: string[] = [];
		const steps = createRunStepLog({
			send: (batch, applied) => send(receipt, batch, applied),
			onMessage: () => {},
			log: (event) => logs.push(event),
		});
		const step = steps.add("message", "Completed a check");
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
			expect(queued.steps).toEqual([step!]);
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

	test("list verbs do not send an out-of-range --limit or silently truncate interaction-list", async () => {
		const tooMany = makeContext({ limit: 500 });
		await expect(capture("approval-list", tooMany.ctx)).rejects.toThrow(
			"work approval-list --limit requires an integer from 1 to 100",
		);
		expect(tooMany.sources).toEqual([]);

		const { ctx, sources } = makeContext({ limit: 20 }, undefined, () => ({
			data: [],
			nextCursor: null,
			hasMore: false,
			observedAt: "2026-12-15T00:00:00.000Z",
		}));
		const result = await capture("interaction-list", ctx);
		expect(result.code).toBe(0);
		expect(result.err).toContain(
			"work interaction-list returns at most 5 rows; using --limit 5 instead of 20.",
		);
		expect(sources).toEqual([
			`work.list_work_interaction_cli_rows(${JSON.stringify({ limit: 5 })})`,
		]);
	});

	test("readiness-projection reports when it caps --limit on stderr", async () => {
		const response = { data: [] };
		for (const limit of [undefined, 50, 100]) {
			const { ctx, sources } = makeContext(
				{ limit },
				undefined,
				() => response,
			);
			const result = await capture("readiness-projection", ctx);
			expect(result.code).toBe(0);
			expect(JSON.parse(result.out.join("\n"))).toEqual(response);
			expect(result.err).toEqual(
				limit === 100
					? [
							"work readiness-projection returns at most 50 rows; using --limit 50 instead of 100.",
						]
					: [],
			);
			expect(sources).toEqual([
				`work.list_work_queue_readiness(${JSON.stringify({ limit: limit === undefined ? 25 : 50 })})`,
			]);
		}
	});

	test("structured verbs resolve a Work id prefix and admission-get needs no --input", async () => {
		const { ctx, sources } = makeContext({}, undefined, (source) =>
			source.startsWith("work.list_work_item_cli_rows(")
				? {
						view: "resolve",
						data: [boardRow({})],
						pagination: { limit: 2, offset: 0, total: 1, hasMore: false },
					}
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

	test("work list rejects an out-of-range --limit before any board call", async () => {
		for (const limit of [0, 101]) {
			const { ctx, sources } = makeContext({ limit });
			await expect(capture("list", ctx)).rejects.toThrow(
				"work list --limit requires an integer from 1 to 100",
			);
			expect(sources).toEqual([]);
		}
	});

	test("ledger verbs reject an out-of-range --limit before any board call", async () => {
		for (const [verb, limit] of [
			["attempts", 500],
			["evidence", 0],
			["events", 1.5],
		] as const) {
			const { ctx, sources } = makeContext({ limit });
			await expect(capture(`${verb} ${ITEM}`, ctx)).rejects.toThrow(
				`work ${verb} --limit requires an integer from 1 to 100`,
			);
			expect(sources).toEqual([]);
		}
	});

	test("refuses Work writes when the native gateway context or catalog cannot be trusted", async () => {
		for (const scenario of [
			"null",
			"force",
			"org",
			"anonymous",
			"catalog-endpoint",
		]) {
			const fixture = makeContext({ doneWhen: "An exact result" });
			const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
			fixture.ctx.client.callTool = (async (
				name: string,
				args: Record<string, unknown>,
				options: unknown,
			) => {
				if (name !== "get_info") return invoke(name, args, options as never);
				const bootstrap = nativeBootstrapFixture();
				if (scenario === "null") return { ...bootstrap, nativeContext: null };
				if (scenario === "force")
					bootstrap.nativeContext.nativeTransportAvailable = false;
				if (scenario === "org") bootstrap.nativeContext.organizationId = ITEM;
				if (scenario === "anonymous")
					bootstrap.nativeContext.actor.authType = "anonymous";
				if (scenario === "catalog-endpoint")
					bootstrap.nativeCatalog.search.endpoint = "workItems/create";
				return bootstrap;
			}) as TedixHomeClient["callTool"];
			expect((await capture(`accept ${ITEM}`, fixture.ctx)).code).toBe(
				WORK_EXIT_FAIL,
			);
			expect(fixture.nativeCalls.map((c) => c.name)).not.toContain(
				"catalog_search",
			);
			expect(fixture.sources).toEqual([]);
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

	test("does not replay a read-shaped mutation on ambiguous connection loss", async () => {
		const fixture = modernContext({ input: "{}" });
		let calls = 0;
		const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
		fixture.ctx.client.callTool = (async (
			name: string,
			args: Record<string, unknown>,
			options: unknown,
		) => {
			if (name === "configured_work__plan_work_execution_clusters") {
				calls++;
				throw new Error("connection closed after execution");
			}
			return invoke(name, args, options as never);
		}) as TedixHomeClient["callTool"];
		expect((await capture("clusters", fixture.ctx)).code).toBe(WORK_EXIT_FAIL);
		expect(calls).toBe(1);
		await fixture.client.close();
	});
});

describe("claim discovery retry budget", () => {
	test("never resends an admission whose response times out", async () => {
		const fixture = makeContext({}, undefined, () => {
			throw new Error("Native call deadline elapsed");
		});
		expect((await capture(`start ${ITEM}`, fixture.ctx)).code).toBe(
			WORK_EXIT_FAIL,
		);
		expect(
			fixture.sources.filter((source) => source.includes("start_work_attempt")),
		).toHaveLength(1);
	});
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

	test.each([0, 7])(
		"JSON output is one result for command exit %i",
		async (exitCode) => {
			const fixture = commandFixture(`process.exit(${exitCode})`);
			if (exitCode === 0 && process.platform !== "win32")
				fixture.ctx.work.command = ["true"];
			fixture.ctx.json = true;
			const result = await capture(`run ${ITEM}`, fixture.ctx);
			expect(result.code).toBe(exitCode);
			expect(JSON.parse(result.out.join("\n"))).toEqual({
				start: { attempt: { id: ATTEMPT, expiresAt: expect.any(String) } },
				settlement: { id: ITEM },
				...(exitCode === 0 ? { completion: { id: ITEM } } : {}),
				exitCode,
			});
		},
	);

	test("work run renews and settles the started Attempt under a different server session key", async () => {
		const serverSession = "cli:server-session";
		const fixture = commandFixture(
			"await Bun.sleep(300)",
			undefined,
			serverSession,
		);
		expect((await capture(`run ${ITEM}`, fixture.ctx)).code).toBe(0);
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

	test("a refused heartbeat reports a structured lease-lost error with --json", async () => {
		const fixture = makeContext(
			{
				command: [process.execPath, "-e", "await Bun.sleep(900)"],
				note: "Command result",
			},
			undefined,
			(source) => {
				if (source.includes("start_work_attempt"))
					return {
						attempt: {
							id: ATTEMPT,
							expiresAt: new Date(Date.now() + 600).toISOString(),
						},
					};
				if (source.includes("heartbeat_work_attempt"))
					return { code: "FORBIDDEN", status: 403, message: "lease refused" };
				return { id: ITEM };
			},
			{ json: true },
		);
		const result = await capture(`run ${ITEM}`, fixture.ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		const body = JSON.parse(result.out.join("\n"));
		expect(body.reason).toBe("lease_lost");
		expect(body.nextCommands).toContain(`tedix work context ${ITEM}`);
		expect(body.nextCommands).toContain(`tedix work start ${ITEM}`);
		expect(fixture.sources.join(" ")).not.toContain("settle_work_attempt");
	});

	test("stale renewal kills the command before it can write its result", async () => {
		const directory = mkdtempSync(join(tmpdir(), "work-run-"));
		const marker = join(directory, "finished");
		try {
			const fixture = commandFixture(
				`await Bun.sleep(900); await Bun.write(${JSON.stringify(marker)}, 'done')`,
				() => ({
					defined: true,
					code: "CONFLICT",
					status: 409,
					message: "stale attempt",
				}),
			);
			expect((await capture(`run ${ITEM}`, fixture.ctx)).code).toBe(
				WORK_EXIT_FAIL,
			);
			await Bun.sleep(950);
			expect(() => readFileSync(marker)).toThrow();
			expect(fixture.sources.join(" ")).not.toContain("settle_work_attempt");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
