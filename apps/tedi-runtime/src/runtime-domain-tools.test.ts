import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import type { GuestTurnScope } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { tediApprovalRequests } from "@tedix/db/schema-pg/tables/tedis";
import { toJsonRecord } from "@tedix/db/utils/json";
import { runtimeCorePostgres } from "../test/core-postgres";
import { memoryStorage, tediDo } from "../test/tedi-do";
import { BROWSER_TAKEOVER_GATE_KEY } from "./browser-takeover-gate";

import {
	browserTakeoverGateKey,
	runtimeBrowserTakeover,
} from "./runtime-browser-takeover";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";
import { sizeTediPage } from "./runtime-workspace-cloud-browser";
import {
	cloudBrowserStateKey,
	workspaceCloudBrowserKey,
} from "./workspace-cloud-browser-state";

const options = { toolCallId: "domain-test", messages: [] };

// Exercise the parent tool entry points so extraction must preserve their wiring.
{
	await using postgres = await runtimeCorePostgres();
	const calls: unknown[] = [];
	const agent = tediDo({
		state: { orgId: "org-example", tediId: "tedi-example", slug: "example" },
		ensureIdentity: async () => {},
		env: {
			...postgres.env,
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
				browser_click: {
					execute: async () => {
						calls.push("click");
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
	assert.equal(tools.browser_click.needsApproval, true);
	const personTools = agent.browserAiTools(null, {
		...binding,
		signInUserId: "sender",
	});
	assert.equal(personTools.browser_execute.needsApproval, true);
	assert.equal(personTools.browser_click.needsApproval, undefined);
	assert.equal(personTools.use_signed_in_site.needsApproval, undefined);
	await personTools.browser_click.execute({ selector: "#post" }, options);
	assert.deepEqual(calls.splice(0), ["browser_click", 7, "click"]);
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

{
	const controlUrl = "https://live.browser.run/ui/view?token=fixture-only";
	const approvalId = crypto.randomUUID();
	const calls: unknown[] = [];
	const host = {
		state: { orgId: "org-example", tediId: "tedi-example" },
		ensureIdentity: async () => {},
		env: {
			API_SERVICE: {
				fetch: async (request: Request) => {
					assert.equal(
						new URL(request.url).pathname,
						"/rpc/tediApprovals/create",
					);
					calls.push(((await request.json()) as { json: unknown }).json);
					return Response.json({
						json: {
							id: approvalId,
							expiresAt: new Date(Date.now() + 60_000).toISOString(),
							status: "pending",
						},
					});
				},
			},
		},
		ctx: {
			storage: {
				get: async () => undefined,
				put: async (key: string, value: unknown) => calls.push({ key, value }),
			},
		},
		getBrowserBudgetStore: () => ({ status: () => ({ limit: 7 }) }),
	} as unknown as RuntimeToolAuthorityHost;
	const key = JSON.stringify([
		"guest-chat",
		"workspace",
		"conversation",
		"sender",
	]);
	const session = {
		mode: "dynamic",
		signature: "dynamic",
		tools: {},
		currentSessionId: async () => "browser",
		close: async () => true,
		liveView: async () => ({
			sessionId: "browser",
			expiresInMs: 60_000,
			targets: [
				{
					targetId: "tab",
					pageUrl: "https://example.com/disposable",
					url: controlUrl,
					type: "page",
				},
			],
		}),
	} as const;
	const result = await runtimeBrowserTakeover.requestBrowserTakeover.call(
		host,
		{ reason: "operator_takeover", note: "Take the disposable tab.", limit: 7 },
		null,
		{
			key,
			workspaceId: "workspace",
			conversationId: "conversation",
			session: { ...session, liveView: session.liveView },
		},
	);
	const [request, stored] = calls as [
		{ actionType: string; payload: Record<string, unknown> },
		{ key: string; value: { approvalRequestId: string; sessionId: string } },
	];
	assert.equal(request.actionType, "browser.live_view_takeover");
	assert.equal(request.payload.conversationId, "conversation");
	assert.equal(request.payload.workspaceId, "workspace");
	assert.equal(request.payload.workspaceBrowserKey, key);
	assert.deepEqual(request.payload.targets, [
		{ targetId: "tab", pageUrl: "https://example.com", title: null },
	]);
	assert.equal(stored.key, browserTakeoverGateKey(key));
	assert.equal(stored.value.approvalRequestId, approvalId);
	assert.equal(stored.value.sessionId, "browser");
	assert.equal(
		(result as { approvalRequestId: string }).approvalRequestId,
		approvalId,
	);
	assert.doesNotMatch(
		JSON.stringify({ request, result }),
		/live\.browser\.run|fixture-only/,
	);
}

// The approval workflow's one read closes the browser on every ending. A late
// repeat must leave alone the browser the chat has opened since.
{
	await using postgres = await runtimeCorePostgres();
	await postgres.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-example', 'Example', 'example');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-example', 'org-example', 'Example', 'example');
	`);
	for (const ending of ["approved", "rejected", "expired"] as const) {
		const id = crypto.randomUUID();
		const key = JSON.stringify(["guest-chat", "workspace", "chat", ending]);
		const at = (ms: number) => new Date(Date.now() + ms).toISOString();
		const expiresAt = at(ending === "expired" ? -1_000 : 60_000);
		const payload = {
			kind: "browser_live_view_takeover",
			sessionId: "handed-off",
			workspaceBrowserKey: key,
		};
		await postgres.db.insert(tediApprovalRequests).values({
			id,
			tediId: "tedi-example",
			orgId: "org-example",
			actionType: "browser.live_view_takeover",
			description: "Handoff",
			payload,
			status: ending,
			createdAt: at(-2_000),
			expiresAt,
		});
		const browserEntry = `browser-session:cdp:reuse:${key}`;
		const storage = memoryStorage({
			[browserTakeoverGateKey(key)]: {
				approvalRequestId: id,
				expiresAt,
				sessionId: "handed-off",
			},
			[browserEntry]: { sessionId: "handed-off" },
		});
		const closed: string[] = [];
		const agent = tediDo({
			state: { orgId: "org-example", tediId: "tedi-example" },
			ensureIdentity: async () => {},
			ctx: {
				storage,
				waitUntil: () => {},
				exports: { CodemodeRuntime: class {} },
				facets: { get: () => ({}) },
			},
			env: {
				...postgres.env,
				LOADER: {},
				BROWSER: {
					fetch: async (url: string, init?: RequestInit) => {
						assert.equal(init?.method, "DELETE");
						closed.push(url.split("/").at(-1)!);
						return new Response();
					},
					quickAction: async () => new Response(),
				},
			},
		});
		const read = () =>
			agent.guestBrowserTakeover({
				tediId: "tedi-example",
				organizationId: "org-example",
				approvalRequestId: id,
			});
		const over = { status: ending, sameSession: false, targets: [] };
		assert.deepEqual(await read(), over);
		assert.deepEqual(closed, ["handed-off"]);
		storage.data.set(browserEntry, { sessionId: "opened-later" });
		assert.deepEqual(await read(), over);
		assert.deepEqual(closed, ["handed-off"]);
	}

	// The panel launches the guarded browser once. Its grants, the agent gate,
	// and a resolved takeover all refer to that same browser.
	const scope: GuestTurnScope = {
		tediId: "tedi-example",
		organizationId: "org-example",
		trust: "trusted",
		senderUserId: "person-example",
		tediOwnerUserId: null,
		workspaceId: "workspace",
		conversationId: "person-browser",
		othersCanOpen: true,
	};
	const storage = memoryStorage();
	const target = {
		type: "page",
		id: "tab",
		url: "https://example.com/",
		devtoolsFrontendUrl: "https://live.browser.run/ui/view?wss=fixture-connect",
	};
	const grants: Array<{
		sessionId: string;
		targetId: string;
		guardrails?: { mode: string };
	}> = [];
	let launches = 0;
	let closable = 0;
	const closedTabs: string[] = [];
	let whileViewing: (() => Promise<void>) | undefined;
	let charged = 0;
	let executed = 0;
	const agent = tediDo({
		state: {
			orgId: scope.organizationId,
			tediId: scope.tediId,
			toolPolicy: {
				browserEgress: {
					allowedHostnames: ["example.com"],
					deniedHostnames: [],
				},
			},
		},
		ensureIdentity: async () => {},
		computerWorkspace: () => ({ workspace: {} }),
		getBrowserBudgetStore: () => ({
			status: () => ({ limit: 50 }),
			consume: () => {
				charged++;
			},
			observePersistentWindow: () => {},
			endPersistentWindow: () => {},
		}),
		ctx: { storage, waitUntil: () => {} },
		env: {
			...postgres.env,
			BROWSER: {
				acquire: async (input: {
					guardrails: { allowedDomains: string[] };
				}) => {
					assert.deepEqual(input.guardrails, {
						allowedDomains: ["example.com"],
					});
					launches++;
					return { sessionId: "same-browser" };
				},
				closeSession: async () => {
					if (closable-- > 0) return;
					assert.fail("Handoff must keep the original browser");
				},
				fetch: async (url: string) => {
					assert.match(url, /same-browser\/json\/list$/);
					return Response.json([target]);
				},
				quickAction: async () => new Response(),
				devtools: {
					closeTarget: async (_session: string, id: string) => {
						closedTabs.push(id);
						return { message: "Target is closing" };
					},
					listTargets: async () => [
						{ ...target, id: "older-tab", url: "https://example.com/older" },
						target,
					],
				},
				getLiveView: async (
					sessionId: string,
					options: {
						mode: string;
						targetId: string;
						guardrails?: { mode: string };
					},
				) => {
					// Only the single-page view shows the tab it was asked for.
					assert.equal(
						options.mode,
						options.guardrails && options.targetId === target.id
							? "tab"
							: "full",
					);
					await whileViewing?.();
					grants.push({
						sessionId,
						targetId: options.targetId,
						guardrails: options.guardrails,
					});
					return { devtoolsFrontendUrl: target.devtoolsFrontendUrl, options };
				},
			},
			LOADER: {
				load: () => ({
					getEntrypoint: () => ({
						evaluate: async () => ({
							logs: [],
							result: { tabId: target.id, page: target.url, calls: ++executed },
						}),
					}),
				}),
			},
			API_SERVICE: {
				fetch: async (request: Request) => {
					const { json } = (await request.json()) as {
						json: { payload: Record<string, unknown> };
					};
					assert.doesNotMatch(JSON.stringify(json.payload), /fixture-connect/);
					const id = crypto.randomUUID();
					const expiresAt = new Date(Date.now() + 60_000).toISOString();
					await postgres.db.insert(tediApprovalRequests).values({
						id,
						tediId: scope.tediId,
						orgId: scope.organizationId,
						actionType: "browser.live_view_takeover",
						description: "Handoff",
						payload: toJsonRecord(json.payload),
						status: "pending",
						createdAt: new Date().toISOString(),
						expiresAt,
					});
					return Response.json({ json: { id, expiresAt, status: "pending" } });
				},
			},
		},
	});
	const panel = (type: string, params = {}) =>
		agent.workspaceCloudBrowser(scope, { type, ...params });
	const tool = (toolName: string, args: Record<string, unknown>) =>
		agent.guestToolRun({ ...scope, tool: toolName, args });
	const browse = () =>
		tool("browser_execute", { code: "async () => ({ used: true })" });

	// In a chat others can open, a tedi never browses in a browser of its own.
	const alone = await agent.guestToolRun({
		...scope,
		conversationId: "team-chat",
		othersCanOpen: true,
		tool: "browser_execute",
		args: { code: "async () => ({ used: true })" },
	});
	assert.equal(alone.status, "refused", JSON.stringify(alone));
	assert.match(alone.reason, /only in the browser the sender opened/);
	assert.equal(
		(await panel("open", { url: "https://elsewhere.example/" })).state,
		"error",
	);
	assert.equal(charged, 0);
	const opened = await panel("open", { url: target.url });
	assert.equal(opened.state, "person");
	assert.equal(
		(await panel("status", { connect: true })).view.url,
		target.devtoolsFrontendUrl,
	);
	const otherMember = await agent.guestToolRun({
		...scope,
		senderUserId: "another-member",
		tool: "browser_execute",
		args: { code: "async () => ({ used: true })" },
	});
	assert.equal(otherMember.status, "refused");
	const controlKey = cloudBrowserStateKey(workspaceCloudBrowserKey(scope));
	const personControl = storage.data.get(controlKey) as Record<string, unknown>;
	storage.data.set(controlKey, {
		...personControl,
		signedInSite: "example.com",
	});
	const signedIn = await browse();
	assert.equal(signedIn.status, "refused");
	assert.match(signedIn.reason, /use_signed_in_site/);
	assert.equal((await panel("status")).revision, opened.revision);
	storage.data.set(controlKey, personControl);
	const denied = await tool("browser_open", {
		url: "https://elsewhere.example/",
	});
	assert.equal(denied.status, "refused");
	assert.deepEqual(storage.data.get(controlKey), personControl);
	assert.equal(executed, 1);
	assert.equal(charged, 1);
	assert.equal((await browse()).status, "ok");
	const watching = await panel("status", { connect: true });
	assert.equal(watching.state, "tedi");
	assert.notEqual(watching.revision, opened.revision);
	assert.equal(watching.view.url, target.devtoolsFrontendUrl);
	assert.equal(
		(storage.data.get(controlKey) as Record<string, unknown>).tediHeld,
		true,
	);
	assert.equal(executed, 2);
	const tookBack = await panel("take", { revision: watching.revision });
	assert.equal(tookBack.state, "person");
	assert.notEqual(tookBack.revision, watching.revision);
	assert.equal((await tool("browser_open", { url: target.url })).status, "ok");
	assert.equal((await panel("status")).state, "tedi");

	const requested = await tool("request_browser_takeover", {
		reason: "operator_takeover",
		note: "Please continue here.",
	});
	assert.equal(requested.status, "ok");
	const approvalId = requested.result.approvalRequestId;
	const handedOff = await panel("status", { connect: true });
	assert.equal(handedOff.state, "person");
	assert.equal(handedOff.approvalId, approvalId);
	const paused = await browse();
	assert.equal(paused.status, "refused");
	assert.match(paused.reason, /The browser is paused/);
	assert.equal((await panel("status")).revision, handedOff.revision);
	assert.equal(
		(await panel("give", { revision: handedOff.revision })).state,
		"error",
	);
	await postgres.db
		.update(tediApprovalRequests)
		.set({ status: "approved" })
		.where(eq(tediApprovalRequests.id, approvalId));
	assert.deepEqual(
		await agent.guestBrowserTakeover({
			tediId: scope.tediId,
			organizationId: scope.organizationId,
			approvalRequestId: approvalId,
		}),
		{
			status: "approved",
			sameSession: false,
			personStartedBrowser: true,
			targets: [],
		},
	);
	const returned = await panel("give", { revision: handedOff.revision });
	assert.equal(returned.state, "tedi");
	const status = await tool("get_browser_takeover_status", {
		approvalRequestId: approvalId,
	});
	assert.equal(status.result.continuationReady, true);
	assert.doesNotMatch(
		JSON.stringify({ requested, status, storage: [...storage.data] }),
		/fixture-connect/,
	);
	assert.equal(
		(await panel("take", { revision: returned.revision })).state,
		"person",
	);
	assert.equal(
		(await panel("status", { connect: true })).view.url,
		target.devtoolsFrontendUrl,
	);
	assert.deepEqual(grants, [
		{ sessionId: "same-browser", targetId: "older-tab", guardrails: undefined },
		{
			sessionId: "same-browser",
			targetId: "older-tab",
			guardrails: { mode: "readonly" },
		},
		{ sessionId: "same-browser", targetId: "older-tab", guardrails: undefined },
		{ sessionId: "same-browser", targetId: "older-tab", guardrails: undefined },
	]);
	assert.equal(launches, 1);
	assert.equal(charged, 3);

	const privateScope = { ...scope, othersCanOpen: false };
	const newChat = { ...privateScope, conversationId: "tedi-opens" };
	const args = { url: target.url, showInChat: true };
	const presentations: string[] = [];
	const viewer = {
		show: async () => {},
		present: async (revision: string) => {
			presentations.push(revision);
			return true;
		},
	};
	assert.equal(
		(
			await agent.guestToolRun(
				{
					...newChat,
					tool: "browser_open",
					args: { ...args, url: "https://elsewhere.example/" },
				},
				viewer,
			)
		).status,
		"refused",
	);
	assert.equal(launches, 1, "A denied hostname cannot start a presentation");
	const result = await agent.guestToolRun(
		{ ...newChat, tool: "browser_open", args },
		viewer,
	);
	assert.equal(result.status, "ok");
	assert.equal(result.result.chatPanel, "requested");
	assert.equal(launches, 2);
	assert.equal(charged, 4);
	const presented = await agent.workspaceCloudBrowser(newChat, {
		type: "status",
		connect: true,
	});
	assert.equal(presented.state, "tedi");
	assert.equal(presented.view.url, target.devtoolsFrontendUrl);
	assert.deepEqual(presentations, [presented.presentationRevision]);
	assert.deepEqual(
		grants.slice(-2),
		Array(2).fill({
			sessionId: "same-browser",
			targetId: target.id,
			guardrails: { mode: "readonly" },
		}),
	);
	assert.doesNotMatch(
		JSON.stringify({ result, storage: [...storage.data] }),
		/fixture-connect/,
	);

	const previewChat = { ...privateScope, conversationId: "approved-preview" };
	target.url = "https://example.com/draft?_preview=fixture-preview-secret";
	const previewCommand = {
		type: "approved_preview",
		approvalId: crypto.randomUUID(),
		url: target.url,
		expiresAt: Date.now() + 60_000,
	};
	const preview = await agent.workspaceCloudBrowser(
		previewChat,
		previewCommand,
	);
	assert.equal(preview.state, "person");
	assert.equal(preview.privatePreview, true);
	assert.equal(preview.presentationRevision, preview.revision);
	assert.deepEqual(
		await agent.workspaceCloudBrowser(previewChat, previewCommand),
		preview,
	);
	assert.equal(
		launches,
		3,
		"Retrying presentation does not open a second browser",
	);
	assert.equal(
		(
			await agent.workspaceCloudBrowser(previewChat, {
				type: "give",
				revision: preview.revision,
			})
		).state,
		"error",
	);
	const view = await agent.workspaceCloudBrowser(previewChat, {
		type: "status",
		connect: true,
	});
	assert.equal(view.view.url, target.devtoolsFrontendUrl);
	assert.deepEqual(grants.at(-1)?.guardrails, { mode: "readonly" });
	assert.doesNotMatch(
		JSON.stringify({ preview, view, storage: [...storage.data] }),
		/fixture-preview-secret/,
	);
	// The panel's status check is still running when the tedi opens a page.
	target.url = "https://example.com/";
	closable = 1;
	let opening: ReturnType<typeof agent.guestToolRun> | undefined;
	whileViewing = async () => {
		whileViewing = undefined;
		opening = agent.guestToolRun(
			{ ...previewChat, tool: "browser_open", args },
			viewer,
		);
		await new Promise((resolve) => setTimeout(resolve, 20));
	};
	const checked = await agent.workspaceCloudBrowser(previewChat, {
		type: "status",
		connect: true,
	});
	assert.equal(checked.privatePreview, true);
	const replaced = await opening;
	assert.equal(replaced.status, "ok");
	assert.equal(closable, 0, "The draft's own browser is closed");
	const shown = await agent.workspaceCloudBrowser(previewChat, {
		type: "status",
	});
	assert.equal(shown.state, "tedi");
	assert.equal(shown.privatePreview, undefined);
	// The next page takes the place of the one shown before.
	const before = target.id;
	target.id = "next-tab";
	const next = await agent.guestToolRun(
		{ ...previewChat, tool: "browser_open", args },
		viewer,
	);
	assert.equal(next.result.chatPanel, "requested");
	assert.deepEqual(closedTabs, [before]);
}

// A watched tedi's page takes the panel's size by resizing the window only.
{
	const sent: [string, unknown][] = [];
	const cdp = (page: { clientWidth: number; clientHeight: number }) => ({
		attachToTarget: async () => "page-session",
		send: async (method: string, params: unknown) => {
			sent.push([method, params]);
			if (method === "Target.getTargets")
				return {
					targetInfos: [
						{ type: "page", targetId: "blank", url: "about:blank" },
						{ type: "page", targetId: "shown", url: "https://example.com/" },
					],
				};
			if (method === "Browser.getWindowForTarget")
				return { windowId: 7, bounds: { width: 800, height: 700 } };
			if (method === "Page.getLayoutMetrics")
				return { cssLayoutViewport: page };
			return {};
		},
	});
	const size = { width: 418, height: 560 };
	await sizeTediPage(
		cdp({ clientWidth: 780, clientHeight: 600 }) as never,
		size,
	);
	assert.deepEqual(sent.at(-1), [
		"Browser.setWindowBounds",
		{ windowId: 7, bounds: { width: 438, height: 660 } },
	]);
	assert.deepEqual(sent[1], [
		"Browser.getWindowForTarget",
		{ targetId: "shown" },
	]);
	sent.length = 0;
	await sizeTediPage(
		cdp({ clientWidth: 418, clientHeight: 560 }) as never,
		size,
	);
	assert.equal(
		sent.some(([method]) => method === "Browser.setWindowBounds"),
		false,
	);
}
