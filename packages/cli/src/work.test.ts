import { type DiscoveryCache } from "./discovery-cache";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TedixHomeClient } from "./home-client";
import type { TedixHomeClientOptions } from "./home-client-transport";
import { createLaneHeartbeat, createLaneStepSender } from "./lane-heartbeat";
import { createLeaseWatch } from "./lane-leases";
import { createRunStepLog } from "./lane-steps";
import { parseOptions } from "./options";
import type { WorkAttemptKey, WorkAttemptStore } from "./work-attempt-store";
import { WORK_EXIT_FAIL } from "./work-identity";
import { WORK_NATIVE_ENDPOINTS } from "./work-native";
import { runWork, type WorkContext, type WorkOptions } from "./work";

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
	const session = "codex:33333333-3333-4333-8333-333333333333";
	const options = { session, ...work };
	if (activeAttempt)
		attemptStore.set(
			{
				workspace: "test",
				actor: options.as ?? "credential",
				agentSession: session,
				workItemId: ITEM,
			},
			activeAttempt,
		);
	const nativeCalls: Array<{
		name: string;
		args: Record<string, unknown>;
		options: unknown;
	}> = [];
	const descriptors = new Map<
		string,
		ReturnType<typeof nativeDescriptorFixture>
	>();
	const invoke = async (
		name: string,
		args: Record<string, unknown>,
		callOptions: unknown,
	) => {
		nativeCalls.push({ name, args, options: callOptions });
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
				? { attempt: { id: ATTEMPT, externalSessionKey: session } }
				: { id: ITEM };
	};
	const client = {
		callTool: invoke,
		callToolWithDestructiveApproval: (
			name: string,
			args: Record<string, unknown>,
			_reason: string,
			options: unknown,
		) => invoke(name, args, options),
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

test.each(["context", "get"])(
	"work %s prints the epic for an epic ID",
	async (verb) => {
		const epic = { workCase: { id: ITEM, title: "A delivery epic" } };
		const fixture = makeContext({}, undefined, (source) => {
			const input =
				verb === "context" ? { id: ITEM, detail: "full" } : { id: ITEM };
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

test("work delegate --done reads the originating lead from the full record", async () => {
	const session = "codex:33333333-3333-4333-8333-333333333333";
	const workItem = { id: ITEM, disposition: "accepted" };
	const completed = { workItem: { ...workItem, disposition: "completed" } };
	const { ctx, sources } = makeContext(
		{ session, done: ITEM, note: "The result was verified." },
		undefined,
		(source) => {
			if (source.startsWith("work.get_work_items_by_id(")) {
				return {
					workItem:
						source ===
						`work.get_work_items_by_id(${JSON.stringify({ id: ITEM, detail: "full" })})`
							? {
									...workItem,
									metadata: { delegation: { leadSession: session } },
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

test("work relate adds an outgoing relation that work context shows", async () => {
	const other = "44444444-4444-4444-8444-444444444444";
	const edge = {
		id: "55555555-5555-4555-8555-555555555555",
		fromWorkItemId: ITEM,
		toWorkItemId: other,
		relationType: "blocks",
		createdAt: "2026-10-07T12:00:00Z",
	};
	const { options } = parseOptions([
		"work",
		"relate",
		ITEM,
		other,
		"--kind",
		"blocks",
	]);
	let relations: (typeof edge)[] = [];
	const { ctx, nativeCalls } = makeContext(
		{ kind: options.workKind },
		undefined,
		(source) => {
			if (source.startsWith("work.add_relation(")) {
				relations = [edge];
				return edge;
			}
			if (source.startsWith("work.get_work_items_by_id(")) {
				return {
					workItem: { id: ITEM, title: "Work with a relation" },
					relationPage: { relations, truncated: false },
				};
			}
			return { data: [], nextCursor: null };
		},
		{ json: false },
	);

	const result = await capture(`relate ${ITEM} ${other}`, ctx);
	expect(result.code).toBe(0);
	expect(nativeCalls).toContainEqual(
		expect.objectContaining({
			name: "configured_work__add_relation",
			args: { id: ITEM, toWorkItemId: other, relationType: "blocks" },
		}),
	);
	const context = await capture(`context ${ITEM}`, ctx);
	expect(context.code).toBe(0);
	expect(context.out).toContain(`  · blocks ${other}`);
	const json = await capture(`context ${ITEM}`, { ...ctx, json: true });
	expect(JSON.parse(json.out.join("\n")).relations).toEqual([edge]);
});

test("work verification reads one item and reports its verdict and later outcomes", async () => {
	const report = {
		workItemId: ITEM,
		observedAt: "2026-10-09T12:00:00Z",
		delivery: {
			completedAt: "2026-10-08T12:00:00Z",
			reviewPolicy: "check",
			verificationMethod: "check",
			checkVerdict: "fail",
			reopened: true,
			fixes: 1,
			incidents: 2,
			observedChecks: 1,
			personWaitSeconds: 30,
		},
	};
	const { ctx, sources } = makeContext({}, undefined, () => report, {
		json: false,
	});
	const result = await capture(`verification ${ITEM}`, ctx);
	expect(result.code).toBe(0);
	expect(sources).toEqual([
		`work.get_work_item_verification_outcomes(${JSON.stringify({ id: ITEM })})`,
	]);
	expect(result.out.join("\n")).toContain("Check verdict: fail");
	expect(result.out.join("\n")).toContain(
		"reopened yes · fixes 1 · incidents 2",
	);
	expect(result.out.join("\n")).toContain("Time waiting on people: 30s");
	const { options } = parseOptions(["work", "verification", ITEM, "--json"]);
	const json = await capture(`verification ${ITEM}`, {
		...ctx,
		json: options.json === true,
	});
	expect(JSON.parse(json.out.join("\n"))).toEqual(report);
});

test("work activity follows history pages until it reaches the requested hour", async () => {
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

test("work health prints project findings and preserves the report in JSON", async () => {
	const project = "55555555-5555-4555-8555-555555555555";
	const report = {
		orgId: TEST_ORG,
		projectId: project,
		generatedAt: "2026-10-07T12:00:00Z",
		idleThresholdDays: 14,
		dupThreshold: 0.85,
		scannedCount: 20,
		duplicates: [
			{
				canonicalWorkItemId: ITEM,
				duplicateWorkItemIds: ["another-work-item"],
				workItemIds: [ITEM, "another-work-item"],
				normalizedTitle: "repair the import",
				method: "exact",
				suggestedAction: "link_duplicates",
			},
		],
		idleAccepted: [
			{
				workItemId: ITEM,
				title: "Repair the import",
				disposition: "accepted",
				readiness: "ready",
				lastActivityAt: "2026-09-17T12:00:00Z",
				idleDays: 20,
				suggestedAction: "review_idle",
			},
		],
		naming: [
			{
				workItemId: ITEM,
				issue: "orphan_project",
				detail: "The project could not be found.",
				suggestedAction: "flag",
			},
		],
		expiredAttempts: [
			{
				workItemId: ITEM,
				attemptId: ATTEMPT,
				executorType: "external_agent",
				executorId: "test-agent",
				executorSessionId: null,
				expiresAt: null,
				suggestedAction: "flag",
			},
		],
		counts: {
			duplicateClusters: 1,
			duplicateItems: 2,
			idleAccepted: 1,
			naming: 1,
			expiredAttempts: 1,
		},
		truncated: { scan: true, idleAccepted: false, expiredAttempts: false },
	};
	const { options } = parseOptions(["work", "health", "--project", project]);
	const fixture = makeContext(
		{ project: options.workProject },
		undefined,
		() => report,
		{ json: false },
	);
	const human = await capture("health", fixture.ctx);
	expect(human.code).toBe(0);
	expect(fixture.sources).toEqual([
		`work.get_work_graph_health(${JSON.stringify({ projectId: project })})`,
	]);
	const summary = human.out.join("\n");
	expect(summary).toContain("Possible duplicates");
	expect(summary).toContain("idle for 20 days");
	expect(summary).toContain("The project could not be found.");
	expect(summary).toContain(`expired attempt ${ATTEMPT}`);
	expect(summary).toContain("There may be more findings.");
	const json = await capture("health", { ...fixture.ctx, json: true });
	expect(json.code).toBe(0);
	expect(JSON.parse(json.out.join("\n"))).toEqual(report);
});

test("work scorecard prints the scorecard rows as a table or JSON", async () => {
	const daily = [
		{
			agent: "codex",
			runs: 5,
			finished: 3,
			failed: 1,
			model: "model-a, model-b",
		},
		{ agent: "Juniper (tedi)", runs: 2, finished: 2, failed: 0, model: null },
	];
	const respond = () => ({ daily });
	const { ctx, sources } = makeContext({}, undefined, respond);
	expect(await capture("scorecard", ctx)).toEqual({
		code: 0,
		out: [JSON.stringify(daily)],
		err: [],
	});
	expect(sources).toEqual(["work.get_agent_scorecard({})"]);
	const text = makeContext({}, undefined, respond, { json: false });
	const result = await capture("scorecard", text.ctx);
	expect(result.code).toBe(0);
	expect(result.out.map((line) => line.replace(/\s{2,}/g, " | "))).toEqual([
		"AGENT | RUNS | FINISHED | FAILED | MODEL",
		"codex | 5 | 3 | 1 | model-a, model-b",
		"Juniper (tedi) | 2 | 2 | 0 | —",
	]);
});

test("work find sends search words to the resolve projection", async () => {
	const query = "resource pools requirements reservations";
	const { ctx, nativeCalls } = makeContext({}, undefined, () => ({
		view: "resolve",
		data: [
			{
				id: ITEM,
				title:
					"Decide the fate of resource pools, requirements and reservations",
				workKind: "research",
				disposition: "completed",
				riskLevel: "low",
				priority: "low",
				projectId: null,
				createdAt: "2026-10-07T12:00:00.000Z",
				landedAt: null,
			},
		],
		pagination: { limit: 20, offset: 0, total: 1, hasMore: false },
	}));
	const result = await capture(`find ${query}`, ctx);
	expect(result.code, [...result.out, ...result.err].join("\n")).toBe(0);
	expect(
		nativeCalls.find(
			({ name }) => name === "configured_work__list_work_item_cli_rows",
		)?.args,
	).toMatchObject({
		view: "resolve",
		searchText: query,
	});
	expect(
		JSON.parse(result.out.join("\n")).data.map((row: { id: string }) => row.id),
	).toEqual([ITEM]);
});

test("work portfolio uses OS health and open counts and the area's full readiness count", async () => {
	const { options } = parseOptions(["work", "portfolio", "--json"]);
	const { ctx, sources } = makeContext(
		{},
		undefined,
		(source) => {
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
						{
							id: ITEM,
							title: "Ready item after the first page of counts",
							disposition: "accepted",
							workKind: "coding",
							riskLevel: "low",
							priority: "normal",
							projectId: ITEM,
							createdAt: "2026-10-07T12:00:00.000Z",
							landedAt: null,
							activeAttempt: null,
							readiness: { state: "ready", ready: true, reason: null },
						},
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
		},
		{ json: options.json },
	);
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
	expect(sources[1]).toContain(`"projectId":"${ITEM}"`);
	expect(sources[1]).toContain('"includeReadiness":true');
});

test("work list ends with reason totals even when more rows are available", async () => {
	const { ctx, sources } = makeContext(
		{ disposition: "accepted", limit: 1 },
		undefined,
		() => ({
			view: "board",
			data: [
				{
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
				},
			],
			pagination: { limit: 1, offset: 0, total: 501, hasMore: true },
			readinessCounts: {
				ready: 497,
				notReady: 3,
				notReadyByReason: { waiting_for_check: 1, failure_limit: 2 },
				truncated: true,
			},
		}),
		{ json: false },
	);
	const { code, out, err } = await capture("list", ctx);
	expect(err).toEqual([]);
	expect(code).toBe(0);
	expect(sources[0]).toContain('"includeReadinessReasons":true');
	expect(out.at(-2)).toContain("Showing 1 of 501");
	expect(out.at(-1)).toBe(
		"Readiness: 497 ready, 3 not ready of 500 accepted (first 500 evaluated). Not-ready reasons: 2 failure limit, 1 waiting for check.",
	);
});

test("work readiness without an item reports grouped blockers for the project", async () => {
	const group = {
		capability: "work.scope authorization",
		count: 2,
		oldestWaitSince: "2026-08-21T00:00:00.000Z",
		workItemId: ITEM,
		grantPath: "Work owner: revise and accept the Work scope.",
	};
	const { ctx, sources } = makeContext(
		{ project: ITEM },
		undefined,
		() => ({
			view: "board",
			data: [],
			pagination: { limit: 1, offset: 0, total: 0, hasMore: false },
			readinessCounts: {
				ready: 4,
				notReady: 2,
				truncated: false,
				capabilityBlockers: [group],
			},
		}),
		{ json: true },
	);
	const { code, out, err } = await capture("readiness", ctx);
	expect(code).toBe(0);
	expect(err).toEqual([]);
	expect(JSON.parse(out[0]!)).toEqual({
		projectId: ITEM,
		capabilityBlockers: [group],
		truncated: false,
	});
	expect(sources[0]).toContain(`"projectId":"${ITEM}"`);
	expect(sources[0]).toContain('"includeCapabilityBlockers":true');
	expect(sources[0]).toContain('"workKind":"coding"');
});

test.each([
	[1.23, "$1.23"],
	[null, "cost unknown"],
	[0, "$0.00"],
] as const)(
	"work context renders runner metrics with cost %s",
	async (cost, label) => {
		const route = {
			executor: "opencode",
			modelProvider: "lmstudio",
			model: "qwen/example-4b",
		};
		const runnerMetrics = {
			harness: "opencode",
			modelId: "lmstudio/qwen/example-4b",
			tokensIn: 706_000,
			tokensOut: 4_200,
			estimatedCostUsd: cost,
			wallTimeMs: 7_800_000,
			cachedTokens: 200_000,
		};
		const respond = (source: string) => {
			if (source.startsWith("work.list_work_attempt_cli_rows(")) {
				const time = "2026-10-07T12:00:00Z";
				return {
					data: [
						{
							id: ATTEMPT,
							attemptNumber: 1,
							runtimeState: "finished",
							outcome: "succeeded",
							executorType: "external_agent",
							executorId: "fixture-agent",
							externalSessionKey: null,
							startedAt: time,
							heartbeatAt: time,
							expiresAt: null,
							finishedAt: time,
							summary: null,
							route,
							checkoutRepository: "example/web",
							runnerMetrics,
						},
					],
					nextCursor: null,
				};
			}
			return { workItem: { id: ITEM, title: "Metrics example" } };
		};
		const human = makeContext({}, undefined, respond, { json: false });
		const humanResult = await capture(`show ${ITEM}`, human.ctx);
		expect(humanResult.code).toBe(0);
		expect(humanResult.out).toContain(
			"  Attempt route: opencode · lmstudio/qwen/example-4b",
		);
		expect(humanResult.out).toContain("  Lane checkout: example/web");
		expect(
			humanResult.out.filter((line) => line.includes("Runner metrics:")),
		).toEqual([
			`  Runner metrics: Opencode lmstudio/qwen/example-4b · 706k in / 4.2k out · ${label} · 2 h 10 m`,
		]);

		const json = makeContext({}, undefined, respond);
		const jsonResult = await capture(`context ${ITEM}`, json.ctx);
		expect(jsonResult.code).toBe(0);
		expect(JSON.parse(jsonResult.out.join("\n")).lastAttempt).toMatchObject({
			route,
			checkoutRepository: "example/web",
			runnerMetrics,
		});
	},
);

describe("work comment mutations", () => {
	const commentId = "existing-comment";

	test("rejects evidence on a keyed comment before looking up the Work Item", async () => {
		const { options } = parseOptions([
			"work",
			"comment",
			ITEM.slice(0, 8),
			"x",
			"--evidence",
			"https://example.com/evidence",
			"--idempotency-key",
			"k",
		]);
		const fixture = makeContext({
			evidence: options.workEvidence,
			idempotencyKey: options.idempotencyKey,
		});
		await expect(capture(options.prompt ?? "", fixture.ctx)).rejects.toThrow(
			"--evidence and --idempotency-key cannot be used together. Drop --idempotency-key to post with evidence, or drop --evidence to keep the key.",
		);
		expect(fixture.nativeCalls).toEqual([]);
	});

	test.each([
		{ kind: "progress", ownAttempt: true, stance: undefined },
		{ kind: "corroboration", ownAttempt: false, stance: "corroborates" },
		{ kind: "contradiction", ownAttempt: true, stance: "contradicts" },
	])("posts evidence as $kind", async ({ ownAttempt, stance }) => {
		const session = "codex:33333333-3333-4333-8333-333333333333";
		const evidenceRef = "https://example.com/report";
		const time = "2026-10-07T12:00:00Z";
		const fixture = makeContext(
			{ session, evidence: evidenceRef, contradicts: stance === "contradicts" },
			undefined,
			(source) =>
				source.startsWith("work.list_work_attempt_cli_rows(")
					? {
							data: [
								{
									id: ATTEMPT,
									attemptNumber: 1,
									executorType: "external_agent",
									executorId: "fixture-agent",
									externalSessionKey: ownAttempt ? session : "codex:other",
									runtimeState: "running",
									outcome: null,
									startedAt: time,
									heartbeatAt: time,
									expiresAt: "2026-10-07T12:05:00Z",
									finishedAt: null,
									summary: null,
								},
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
				metadata: expect.objectContaining({ agentSession: session }),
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
			"--edit",
			["New comment text"],
			"edit_comment",
			{ body: "New comment text" },
		],
		["--delete", [], "delete_comment", {}],
	] as const)(
		"routes %s to the existing comment",
		async (flag, text, tool, fields) => {
			const { options } = parseOptions([
				"work",
				"comment",
				ITEM,
				flag,
				commentId,
				...text,
			]);
			const fixture = makeContext({
				editComment: options.workEditComment,
				deleteComment: options.workDeleteComment,
			});
			const result = await capture(options.prompt ?? "", fixture.ctx);
			expect(result.code).toBe(0);
			expect(fixture.sources).toEqual([
				`work.${tool}(${JSON.stringify({ id: ITEM, commentId, ...fields })})`,
			]);
		},
	);

	test("rejects ambiguous or incomplete mutations before contacting the gateway", async () => {
		const both = makeContext({
			editComment: commentId,
			deleteComment: commentId,
		});
		const edit = makeContext({ editComment: commentId });
		const remove = makeContext({ deleteComment: commentId });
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
		]).toEqual([]);
	});
});

test("work list --readiness not-ready shows what each row waits for, in the table and --json", async () => {
	const dependency = "77777777-7777-4777-8777-777777777777";
	const row = (id: string, state: string, reason: string) => ({
		id,
		title: "Work",
		disposition: "accepted",
		workKind: "coding",
		riskLevel: "low",
		priority: "normal",
		projectId: null,
		createdAt: "2026-10-07T12:00:00.000Z",
		landedAt: null,
		activeAttempt: null,
		readiness: { state, ready: false, reason },
	});
	const respond = () => ({
		view: "board",
		data: [
			row(ITEM, "dependencies_blocked", `Blocked by ${dependency}`),
			row(
				ATTEMPT,
				"not_before",
				"Waits for its start date, 2026-12-20T00:00:00.000Z. No runner starts it earlier.",
			),
			row(
				"88888888-8888-4888-8888-888888888881",
				"capability_blocked",
				"Missing capability gh:push",
			),
			row(
				"88888888-8888-4888-8888-888888888882",
				"evaluation_required",
				"Waiting on a person's answer to an open request",
			),
			row(
				"88888888-8888-4888-8888-888888888883",
				"evaluation_required",
				"Attempt retry limit (3) exhausted; the owner must grant one.",
			),
			row(
				"88888888-8888-4888-8888-888888888884",
				"landed_verifying",
				`Landed, verifying. Waiting for its independent Check ${dependency}.`,
			),
		],
		pagination: { limit: 20, offset: 0, total: 6, hasMore: false },
	});
	const table = await capture(
		"list",
		makeContext({ readiness: "not-ready" }, undefined, respond, { json: false })
			.ctx,
	);
	const lines = table.out.join("\n").split("\n");
	expect(lines[0]).toContain("WAITING");
	expect(
		lines
			.slice(1, 7)
			.map(
				(line) =>
					/dependency|start date|capability|person|failure|check/.exec(
						line,
					)?.[0],
			),
	).toEqual([
		"dependency",
		"start date",
		"capability",
		"person",
		"failure",
		"check",
	]);
	const json = await capture(
		"list",
		makeContext({ readiness: "not-ready" }, undefined, respond, { json: true })
			.ctx,
	);
	expect(
		JSON.parse(json.out[0]!).data.map(
			(item: { waiting: string }) => item.waiting,
		),
	).toEqual([
		`dependency ${dependency}`,
		"start date 2026-12-20T00:00:00.000Z",
		"capability gh:push",
		"person's answer",
		"failure limit",
		`check ${dependency}`,
	]);
});

test("work list --epic sends the epic filter with readiness", async () => {
	const epic = "44444444-4444-4444-8444-444444444444";
	const { options } = parseOptions(["work", "list", "--epic", epic]);
	const fixture = makeContext({ epic: options.workEpic }, undefined, () => ({
		view: "board",
		data: [],
		pagination: { limit: 20, offset: 0, total: 0, hasMore: false },
	}));
	expect((await capture("list", fixture.ctx)).code).toBe(0);
	expect(fixture.sources).toEqual([
		`work.list_work_item_cli_rows({"limit":20,"includeReadiness":true,"epicId":"${epic}","view":"board"})`,
	]);
});

test("work list --search sends a title filter with board readiness and pagination", async () => {
	const { options } = parseOptions([
		"work",
		"list",
		"--search",
		" Work authorization ",
	]);
	const fixture = makeContext(
		{ search: options.search, offset: "2", limit: 3 },
		undefined,
		() => ({
			view: "board",
			data: [],
			pagination: { limit: 3, offset: 2, total: 2, hasMore: false },
		}),
	);
	expect((await capture("list", fixture.ctx)).code).toBe(0);
	expect(fixture.sources).toEqual([
		'work.list_work_item_cli_rows({"limit":3,"titleContains":"Work authorization","includeReadiness":true,"offset":2,"view":"board"})',
	]);
});

describe("work create", () => {
	const epic = "44444444-4444-4444-8444-444444444444";
	const project = "55555555-5555-4555-8555-555555555555";

	test("forwards the risk and model pin and attaches the item to the epic", async () => {
		const { options } = parseOptions([
			"work",
			"create",
			"Fix",
			"--risk",
			"low",
			"--model",
			"example-model",
			"--epic",
			epic,
		]);
		const fixture = makeContext(
			{
				risk: options.workRisk,
				model: options.workModel,
				epic: options.workEpic,
			},
			undefined,
			(source) => {
				if (source.startsWith("work.get_work_case("))
					return { workCase: { id: epic, projectId: project } };
				return { id: ITEM, riskLevel: "low" };
			},
		);
		expect((await capture("create Fix", fixture.ctx)).code).toBe(0);
		expect(fixture.sources).toEqual([
			`work.get_work_case({"caseId":"${epic}","itemLimit":1})`,
			expect.stringContaining(
				`work.create_work_items({"title":"Fix","executorModel":"example-model","riskLevel":"low","projectId":"${project}"`,
			),
			`work.attach_work_case_item({"caseId":"${epic}","workItemId":"${ITEM}"})`,
		]);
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

	test("reports the existing item and recovery command when attachment fails", async () => {
		const fixture = makeContext({ epic }, undefined, (source) => {
			if (source.startsWith("work.get_work_case("))
				return { workCase: { id: epic, projectId: project } };
			if (source.startsWith("work.attach_work_case_item("))
				throw new Error("Connection closed after execution");
			return { id: ITEM };
		});
		const result = await capture("create Fix", fixture.ctx);
		expect(result.code).toBe(WORK_EXIT_FAIL);
		const { error } = JSON.parse(result.out[0]!);
		expect(error.message).toContain(`Created Work Item ${ITEM}`);
		expect(error.message).toContain(
			`tedix work epic-attach ${epic} --input '{"workItemId":"${ITEM}"}'`,
		);
	});
});

describe("canonical work lifecycle", () => {
	test("starts and persists a fenced attempt", async () => {
		const { ctx, sources, attemptStore } = makeContext();
		expect(await runWork(`start ${ITEM}`, ctx)).toBe(0);
		expect(sources[0]).toContain("work.start_work_attempt");
		expect(
			attemptStore.get({
				workspace: "test",
				actor: "credential",
				agentSession: ctx.work.session!,
				workItemId: ITEM,
			}),
		).toBe(ATTEMPT);
	});

	test("heartbeats, submits evidence, and settles with the cached fence", async () => {
		const { ctx, sources } = makeContext(
			{
				claimKey: "tests",
				evidenceKind: "test_report",
				evidence: "artifact://tests",
				evidenceMediaType: "application/json",
				evidenceLabel: "CLI tests",
				evidenceMetadata: '{"suite":"cli"}',
				outcome: "succeeded",
			},
			ATTEMPT,
		);
		expect(await runWork(`heartbeat ${ITEM}`, ctx)).toBe(0);
		expect(await runWork(`submit-evidence ${ITEM}`, ctx)).toBe(0);
		expect(await runWork(`settle ${ITEM}`, ctx)).toBe(0);
		expect(sources[0]).toContain("work.heartbeat_work_attempt");
		expect(sources[1]).toContain("work.submit_work_evidence");
		expect(sources[2]).toContain("work.settle_work_attempt");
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

	test("rejects --as for mutations instead of treating a namespace as authority", async () => {
		const { ctx, sources } = makeContext({ as: "research-lead" });
		await expect(runWork(`start ${ITEM}`, ctx)).rejects.toThrow(
			"--as selects a read-only tedi namespace",
		);
		expect(sources).toHaveLength(0);
	});
});

describe("canonical board errors and credentials", () => {
	test("carries specification conflict details and makes one fresh read the next step", async () => {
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
				nextCommands: [
					`tedix work get ${ITEM}`,
					expect.stringContaining(
						`--expected-work-item-version ${currentVersion}`,
					),
				],
			},
		});
	});

	test("refuses owner OAuth attribution from a detected coding harness", async () => {
		const session = "codex:33333333-3333-4333-8333-333333333333";
		const { ctx, sources } = makeContext({ session }, undefined, undefined, {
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
	discoveryCache?: DiscoveryCache,
) {
	const fixture = makeContext(work, ATTEMPT, response);
	const invoke = fixture.ctx.client.callTool.bind(fixture.ctx.client);
	const wire: Array<{
		method: string;
		name?: string;
		args?: Record<string, unknown>;
	}> = [];
	const fetch: NonNullable<TedixHomeClientOptions["fetch"]> = async (
		_url,
		init,
	) => {
		const request = JSON.parse(String(init?.body));
		wire.push({
			method: request.method,
			name: request.params?.name,
			args: request.params?.arguments,
		});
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
		discoveryCache,
		url: fixture.ctx.mcpUrl!,
		headers: { Authorization: "Bearer fictional-fixture" },
		timeoutMs: 60_000,
		fetch,
	});
	fixture.ctx.client = client;
	return { ...fixture, wire, client, fetch };
}

describe("native Work transport", () => {
	test("retries a late runner heartbeat inside the confirmed lease and counts reply time in the next cadence", async () => {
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

	test.each([true, false])(
		"stops after a stale heartbeat following a lost reply (spawned: %s)",
		async (spawned) => {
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

	test.each([19_000, 21_000])(
		"replays an unconfirmed step batch with a retry response at %i ms",
		async (retryResponseMs) => {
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
		},
	);

	test("epics reports progress and target dates in the table and JSON", async () => {
		const epic = {
			id: ITEM,
			title: "Launch",
			kind: "delivery",
			stage: "executing",
			openItemCount: 3,
			finishedItemCount: 12,
			totalItemCount: 15,
			targetResolutionAt: "2026-12-15T16:00:00Z",
		};
		const empty = {
			...epic,
			id: ATTEMPT,
			title: "New epic",
			openItemCount: 0,
			finishedItemCount: 0,
			totalItemCount: 0,
			targetResolutionAt: null,
		};
		const page = { data: [epic, empty], nextCursor: null };
		const reply = () => page;
		const table = await capture(
			"epics",
			makeContext({}, undefined, reply, { json: false }).ctx,
		);
		expect(table.code).toBe(0);
		expect(table.out).toEqual([
			"ID\tTITLE\tKIND\tSTAGE\tOPEN ITEMS\tPROGRESS\tTARGET DATE",
			`${ITEM}\tLaunch\tdelivery\texecuting\t3\t12/15\t2026-12-15`,
			`${ATTEMPT}\tNew epic\tdelivery\texecuting\t0\t0/0\t—`,
		]);
		const json = await capture(
			"epics",
			makeContext({}, undefined, reply, { json: true }).ctx,
		);
		expect(json.code).toBe(0);
		expect(JSON.parse(json.out.join("\n"))).toEqual(page);
	});

	test("epics follows the cursor up to the requested limit", async () => {
		const { options } = parseOptions([
			"work",
			"epics",
			"--all",
			"--project",
			ITEM,
			"--limit",
			"125",
			"--json",
		]);
		const data = Array.from({ length: 125 }, (_, index) => ({ id: index }));
		const at = "2026-12-10T12:00:00Z";
		const cursor = { at, id: ITEM };
		const nextCursor = { at, id: ATTEMPT };
		const { ctx, sources } = makeContext(
			{ all: options.all, project: options.workProject, limit: options.limit },
			undefined,
			(source) =>
				source.includes('"cursor"')
					? { data: data.slice(100), nextCursor }
					: { data: data.slice(0, 100), nextCursor: cursor },
			{ json: options.json },
		);

		const result = await capture("epics", ctx);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.out.join("\n"))).toEqual({ data, nextCursor });
		expect(sources).toEqual([
			`work.list_work_cases(${JSON.stringify({ limit: 100, projectId: ITEM })})`,
			`work.list_work_cases(${JSON.stringify({ limit: 25, projectId: ITEM, cursor })})`,
		]);
	});

	test("epic-detach sends the epic and Work Item IDs to the detach tool", async () => {
		const caseId = "44444444-4444-4444-8444-444444444444";
		const { ctx, sources } = makeContext({
			input: JSON.stringify({ workItemId: ITEM }),
		});
		expect((await capture(`epic-detach ${caseId}`, ctx)).code).toBe(0);
		expect(sources).toEqual([
			`work.detach_work_case_item(${JSON.stringify({ workItemId: ITEM, caseId })})`,
		]);
	});

	test("fails closed for absent bootstrap, force-CodeMode, wrong org and anonymous actor", async () => {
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
						},
					};
				if (response) return response(source);
				if (source.includes("heartbeat_work_attempt"))
					return { expiresAt: new Date(Date.now() + 600).toISOString() };
				return { id: ITEM };
			},
		);
	}

	test("settles the Attempt it started when the local cache changes", async () => {
		const fixture = commandFixture("await Bun.sleep(50)");
		const store = fixture.attemptStore;
		const get = store.get;
		let replaced = false;
		fixture.ctx.attemptStore = {
			...store,
			get: (key) => {
				const attemptId = get(key);
				if (!replaced && attemptId === ATTEMPT) {
					replaced = true;
					store.set(key, "replacement");
				}
				return attemptId;
			},
		};
		expect((await capture(`run ${ITEM}`, fixture.ctx)).code).toBe(0);
		const settlement = fixture.sources.find((source) =>
			source.includes("settle_work_attempt"),
		);
		expect(settlement).toContain(`"attemptId":"${ATTEMPT}"`);
		expect(
			store.get({
				workspace: "test",
				actor: "credential",
				agentSession: fixture.ctx.work.session!,
				workItemId: ITEM,
			}),
		).toBe("replacement");
	});

	test("a late heartbeat conflict prevents settlement and preserves a replacement Attempt", async () => {
		const fixture = commandFixture("await Bun.sleep(300)", async (source) => {
			if (!source.includes("heartbeat_work_attempt")) return { id: ITEM };
			fixture.attemptStore.set(key, "replacement");
			await Bun.sleep(250);
			return { code: "CONFLICT", status: 409, message: "stale attempt" };
		});
		const key = {
			workspace: "test",
			actor: "credential",
			agentSession: fixture.ctx.work.session!,
			workItemId: ITEM,
		};
		expect((await capture(`run ${ITEM}`, fixture.ctx)).code).toBe(
			WORK_EXIT_FAIL,
		);
		expect(fixture.sources.join(" ")).not.toContain("settle_work_attempt");
		expect(fixture.attemptStore.get(key)).toBe("replacement");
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
