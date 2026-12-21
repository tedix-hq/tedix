import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
	organizationStorageDeletions,
	organizationStorageWrites,
} from "@tedix/db/schema/deletion-inventory";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { tediDo } from "../test/tedi-do";
import { BROWSER_TAKEOVER_GATE_KEY } from "./browser-takeover-gate";

const options = { toolCallId: "domain-test", messages: [] };

// Exercise the parent tool entry points so extraction must preserve their wiring.
{
	const sqlite = new DatabaseSync(":memory:");
	for (const table of [organizationStorageDeletions, organizationStorageWrites])
		for (const ddl of tableDdl(table)) sqlite.exec(ddl);
	const calls: unknown[] = [];
	const agent = tediDo({
		state: { orgId: "org-example", tediId: "tedi-example", slug: "example" },
		ensureIdentity: async () => {},
		env: {
			DB: createD1Facade(sqlite),
			TEDI_STORAGE: {
				async list(input: unknown) {
					calls.push(input);
					return {
						objects: [{ key: "tedi-example/objects/report", size: 6 }],
						truncated: true,
						cursor: "next",
					};
				},
				async get(key: string) {
					calls.push(key);
					return key.endsWith("missing")
						? null
						: {
								arrayBuffer: async () =>
									new TextEncoder().encode("abcdef").buffer,
								size: 6,
								customMetadata: { source: "example" },
							};
				},
				async put(key: string, content: string) {
					calls.push([key, content]);
					return { etag: "etag", version: "version" };
				},
			},
		},
	});
	const tools = agent.objectStoreAiTools(null);
	const listed = await tools.object_store_list.execute(
		{ prefix: "report", limit: 10 },
		options,
	);
	assert.equal(listed.cursor, "next");
	assert.deepEqual(listed.objects, [
		{ path: "report", size: 6, uploaded: null },
	]);
	assert.deepEqual(calls.shift(), {
		prefix: "tedi-example/objects/report",
		limit: 10,
	});
	assert.equal(
		(await tools.object_store_read_text.execute({ path: "../escape" }, options))
			.ok,
		false,
	);
	assert.equal(calls.length, 0);
	const read = await tools.object_store_read_text.execute(
		{ path: "report", maxChars: 3 },
		options,
	);
	assert.equal(read.content, "abc");
	assert.equal(read.chars, 6);
	assert.equal(read.truncated, true);
	assert.deepEqual(
		await tools.object_store_read_text.execute({ path: "missing" }, options),
		{ ok: false, error: "not_found", key: "tedi-example/objects/missing" },
	);
	const written = await tools.object_store_write_text.execute(
		{ path: "report", content: "é" },
		options,
	);
	assert.equal(written.size, 2);
	assert.deepEqual(calls.at(-1), ["tedi-example/objects/report", "é"]);
	agent.state = {};
	const callsBeforeList = calls.length;
	assert.equal((await tools.object_store_list.execute({}, options)).ok, false);
	assert.equal(calls.length, callsBeforeList);
	sqlite.close();
}

{
	const agent = tediDo({ state: { orgId: "org-example" }, env: {} });
	const tools = agent.r2SqlAiTool();
	assert.equal(
		(await tools.r2_sql_query.execute({}, options)).error,
		"not_configured",
	);
	agent.env = {
		CF_ACCOUNT_ID: "account",
		CF_R2_SQL_TOKEN: "test-only",
		R2_SQL_WAREHOUSE: "warehouse",
	};
	const originalFetch = globalThis.fetch;
	const calls: Array<{ url: string; query: string }> = [];
	try {
		globalThis.fetch = async (url, init) => {
			calls.push({
				url: String(url),
				query: JSON.parse(String(init?.body)).query,
			});
			return Response.json({ result: { rows: [{ count: 2 }] } });
		};
		assert.equal((await tools.r2_sql_query.execute({}, options)).ok, false);
		assert.equal(calls.length, 0);
		const result = await tools.r2_sql_query.execute(
			{ select: ["count(*)"] },
			options,
		);
		assert.deepEqual(result.rows, [{ count: 2 }]);
		assert.match(calls[0]!.query, /org-example/);
		assert.match(calls[0]!.url, /accounts\/account\/r2-sql\/query\/warehouse$/);
		await tools.r2_sql_query.execute({ action: "describe_columns" }, options);
		assert.match(calls[1]!.query, /DESCRIBE/);
	} finally {
		globalThis.fetch = originalFetch;
	}
}

{
	const scope = { kind: "conversation", key: "example" };
	const binding = { runId: "run-example" };
	const calls: unknown[] = [];
	const agent = tediDo({
		runDurableCode: (...args: unknown[]) => calls.push(["run", ...args]),
		searchDurableCode: (...args: unknown[]) => calls.push(["search", ...args]),
		describeDurableCode: (...args: unknown[]) =>
			calls.push(["describe", ...args]),
		listDurableCodeExecutions: (...args: unknown[]) =>
			calls.push(["list", ...args]),
		computerCodeRouting: { resolve: async () => ({ ...scope, key: "other" }) },
	});
	const tools = agent.durableCodemodeAiTools(scope, binding);
	await tools.run_durable_code.execute({ code: "code" }, options);
	await tools.search_durable_code.execute({ query: "query" }, options);
	await tools.describe_durable_code.execute({ target: "target" }, options);
	await assert.rejects(
		tools.get_code_execution.execute({ execution_id: "execution" }, options),
		/another Computer workspace/,
	);
	await tools.list_code_executions.execute({ limit: 3 }, options);
	assert.deepEqual(calls, [
		["run", { code: "code" }, scope, binding],
		["search", "query", scope],
		["describe", "target", scope],
		["list", 3, scope],
	]);
}

{
	const calls: unknown[] = [];
	const binding = { runId: "run-example" };
	const agent = tediDo({
		state: {
			budgets: { browserBudgetDaily: 7 },
			toolPolicy: { browser: "always-approve" },
		},
		computerWorkspace: () => ({ workspace: {} }),
		getBrowserSession: () => ({
			tools: {
				browser_execute: {
					execute: async () => {
						calls.push("execute");
					},
				},
			},
			executeEgress: null,
			close: async () => true,
		}),
		browserHostnamePolicies: () => [],
		enforceBrowserTakeoverGate: async (name: string) => {
			calls.push(name);
		},
		getBrowserBudgetStore: () => ({
			consume: (limit: number) => calls.push(limit),
			status: (limit: number) => ({ limit }),
			persistentMinutes: () => ({ day: "2026-10-27", minutes: 5, ms: 300_000 }),
		}),
		requestBrowserTakeover: (...args: unknown[]) => calls.push(args),
		browserTakeoverStatus: (...args: unknown[]) => calls.push(args),
		ctx: {
			storage: {
				get: async () => undefined,
				delete: async (key: string) => {
					calls.push(key);
				},
			},
		},
	});
	const tools = agent.browserAiTools(null, binding);
	assert.equal(tools.browser_execute.needsApproval, true);
	await tools.browser_execute.execute({}, options);
	assert.deepEqual(calls.splice(0), ["browser_execute", 7, "execute"]);
	const budget = await tools.browser_budget_status.execute({}, options);
	assert.equal(budget.limit, 7);
	assert.equal(budget.persistentMinutes.minutes, 5);
	await tools.request_browser_takeover.execute(
		{ reason: "mfa", note: "Continue" },
		options,
	);
	assert.deepEqual(calls.pop(), [
		{ reason: "mfa", note: "Continue", limit: 7 },
		binding,
	]);
	await tools.get_browser_takeover_status.execute(
		{ approvalRequestId: "approval" },
		options,
	);
	assert.deepEqual(calls.pop(), ["approval", 7]);
	await tools.browser_session_close.execute({}, options);
	assert.deepEqual(calls, [BROWSER_TAKEOVER_GATE_KEY]);
}
