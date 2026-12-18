import { strict as assert } from "node:assert";
import type { BrowserHostnamePolicy } from "@tedix/api-contract/schemas/tedi-browser-policy";
import type {
	Browser,
	ListableBrowserSessionStore,
	StoredBrowserSession,
} from "agents/browser";
import { z } from "zod";
import { BrowserBudgetExceededError } from "./browser-budget-store-do";
import {
	BROWSER_EXECUTE_USAGE_HEADING,
	BROWSER_RESTARTED_NOTE,
	type BrowserLaunchMarkerStore,
	SDK_RESTARTED_NOTICE,
	type BrowserSessionLifecycleEvent,
	browserSessionRuntimeEvent,
	browserSessionSignature,
	browserSessionTools,
	createTediBrowserSession,
	governBrowserTools,
} from "./browser-session";
import { browserInteractionTools } from "./browser-interaction-tools";

/**
 * Durable DO storage stand-in: survives a new session object. Holds both the
 * SDK's session records and the launch-guardrail marker.
 */
function memoryStore(): ListableBrowserSessionStore & BrowserLaunchMarkerStore {
	const rows = new Map<string, unknown>();
	return {
		acquireLock: () => ({ release: () => {} }),
		get: (key: string) => rows.get(key) as StoredBrowserSession | undefined,
		set: (key, value) => void rows.set(key, value),
		put: (key, value) => void rows.set(key, value),
		delete: (key) => void rows.delete(key),
		list: (prefix) =>
			new Map(
				[...rows].filter(([key]) => key.startsWith(prefix)) as [
					string,
					StoredBrowserSession,
				][],
			),
	};
}

/** Browser Run binding stand-in: creates sessions, reports dead ones as 410. */
function fakeBrowserRun() {
	const alive = new Set<string>();
	const launches: unknown[] = [];
	let created = 0;
	const binding = {
		async fetch(input: RequestInfo | URL, init?: RequestInit) {
			const url = new URL(String(input));
			if (init?.method === "POST" && url.pathname === "/v1/devtools/browser") {
				launches.push(JSON.parse(String(init.body)));
				const sessionId = `session-${++created}`;
				alive.add(sessionId);
				return Response.json({ sessionId });
			}
			const id = url.pathname.split("/")[4] ?? "";
			if (init?.method === "DELETE") {
				alive.delete(id);
				return new Response(null, { status: 204 });
			}
			return alive.has(id)
				? Response.json([])
				: new Response("gone", { status: 410 });
		},
		quickAction: async () => Response.json({ success: true, result: "" }),
	};
	return { binding, alive, launches, created: () => created };
}

const policy = {
	mode: "persistent" as const,
	name: "research",
	keepAliveMs: 300_000,
};

/**
 * The SDK tool, mocked down to what it does with the Browser: connect one
 * scope to it, which reports a restart when that scope last worked in an
 * earlier browser.
 */
const scopes = new Map<string, string>();
const mockBrowserTool = ((options: { browser: unknown }) => ({
	description: "browser",
	inputSchema: z.object({ code: z.string() }),
	execute: async () => {
		const browser = options.browser as Browser;
		const resolved = await browser.resolve();
		const previous = scopes.get(browser.name);
		scopes.set(browser.name, resolved.sessionId);
		return {
			result: resolved.sessionId,
			...(previous !== undefined && previous !== resolved.sessionId
				? { notice: `${SDK_RESTARTED_NOTICE} before this run.` }
				: {}),
		};
	},
	toModelOutput: () => ({ type: "text" as const, value: "" }),
})) as never;

function turn(
	store: ReturnType<typeof memoryStore>,
	run: ReturnType<typeof fakeBrowserRun>,
	options: {
		events?: BrowserSessionLifecycleEvent[];
		hostnamePolicies?: BrowserHostnamePolicy[];
	} = {},
) {
	return createTediBrowserSession({
		ctx: {} as DurableObjectState,
		browser: run.binding as never,
		loader: {} as WorkerLoader,
		policy,
		hostnamePolicies: options.hostnamePolicies,
		store,
		launchMarkers: store,
		onLifecycle: (event) => void options.events?.push(event),
		persistentTool: mockBrowserTool,
	});
}

const execute = async (session: ReturnType<typeof turn>) =>
	(await session.tools.browser_execute!.execute!(
		{ code: "1" } as never,
		{} as never,
	)) as { result: string; notice?: string };
const restarted = (output: { notice?: string }) =>
	output.notice?.startsWith(BROWSER_RESTARTED_NOTE) === true;

const kinds = (events: BrowserSessionLifecycleEvent[]) =>
	events.map((event) => event.kind);

// A persistent session survives across two turns, each with a fresh
// session object over the same durable store (DO hibernation between turns),
// and the ledger sees it opened then reused.
{
	scopes.clear();
	const store = memoryStore();
	const run = fakeBrowserRun();
	const events: BrowserSessionLifecycleEvent[] = [];
	const first = await execute(turn(store, run, { events }));
	const second = await execute(turn(store, run, { events }));
	assert.equal(first.result, "session-1");
	assert.equal(second.result, "session-1");
	assert.equal(second.notice, undefined);
	assert.equal(run.created(), 1);
	assert.deepEqual(kinds(events), ["opened", "reused"]);
	assert.deepEqual(events[0], {
		kind: "opened",
		name: "research",
		sessionId: "session-1",
		allowedDomains: null,
	});
	assert.deepEqual(run.launches, [{}]);
	assert.equal(await turn(store, run).currentSessionId(), "session-1");
}

// A lost browser is replaced, the restart reaches the model as a note, and
// the ledger records it.
{
	scopes.clear();
	const store = memoryStore();
	const run = fakeBrowserRun();
	const events: BrowserSessionLifecycleEvent[] = [];
	await execute(turn(store, run));
	run.alive.clear();
	const result = await execute(turn(store, run, { events }));
	assert.equal(result.result, "session-2");
	assert.ok(restarted(result));
	assert.deepEqual(kinds(events), ["restarted"]);
}

// An allowlist launches the browser with Browser Run guardrails, again after
// a restart, and browser_execute is no longer refused for it.
const allowHttpbin = [
	{ allowedHostnames: ["httpbin.org", "*.example.com"], deniedHostnames: [] },
];
{
	scopes.clear();
	const store = memoryStore();
	const run = fakeBrowserRun();
	const events: BrowserSessionLifecycleEvent[] = [];
	const session = turn(store, run, { events, hostnamePolicies: allowHttpbin });
	assert.equal(session.executeEgress, null);
	assert.deepEqual(session.allowedDomains, ["*.example.com", "httpbin.org"]);
	await execute(session);
	run.alive.clear();
	await execute(turn(store, run, { hostnamePolicies: allowHttpbin }));
	const guardrails = {
		guardrails: { allowedDomains: ["*.example.com", "httpbin.org"] },
	};
	assert.deepEqual(run.launches, [guardrails, guardrails]);
	assert.deepEqual(
		(events[0] as { allowedDomains: string[] }).allowedDomains,
		guardrails.guardrails.allowedDomains,
	);

	// A different allowlist must not reattach the browser launched under the
	// old guardrails: it is closed and relaunched, reported as a restart.
	const narrowed = [{ allowedHostnames: ["httpbin.org"], deniedHostnames: [] }];
	const changed: BrowserSessionLifecycleEvent[] = [];
	const result = await execute(
		turn(store, run, { events: changed, hostnamePolicies: narrowed }),
	);
	assert.equal(result.result, "session-3");
	assert.ok(restarted(result));
	assert.deepEqual(run.launches.at(-1), {
		guardrails: { allowedDomains: ["httpbin.org"] },
	});
	assert.deepEqual(kinds(changed), ["closed", "restarted"]);
	assert.deepEqual(changed[0], {
		kind: "closed",
		name: "research",
		sessionId: "session-2",
		reason: "egress_changed",
	});
	// The same allowlist on a later turn reuses that browser.
	await execute(turn(store, run, { hostnamePolicies: narrowed }));
	assert.equal(run.created(), 3);
}

// A denylist cannot be a guardrail, so browser_execute stays refused when a
// denied host could otherwise be reached.
{
	const session = turn(memoryStore(), fakeBrowserRun(), {
		hostnamePolicies: [
			{ allowedHostnames: [], deniedHostnames: ["admin.example.com"] },
		],
	});
	assert.deepEqual(session.executeEgress, {
		decision: "deny",
		hostname: null,
		reason: "uninspectable_cdp",
	});
}

// The signature changes with the policy so a cached session is rebuilt.
assert.equal(browserSessionSignature(undefined), "dynamic");
assert.equal(browserSessionSignature({ mode: "dynamic" }), "dynamic");
assert.equal(browserSessionSignature(policy), "persistent:research:300000");
assert.equal(
	browserSessionSignature(policy, allowHttpbin),
	"persistent:research:300000:allow=*.example.com,httpbin.org",
);
assert.equal(
	browserSessionSignature({ mode: "dynamic" }, allowHttpbin),
	"dynamic",
);

// Allowlisted release pointers work at zero allowance and never fall back to Browser Run.
{
	const downloads = "https://downloads.tedix.dev";
	const base = `${downloads}/desktop/nightly`;
	const latestUrl = `${base}/latest.json`;
	const cliUrl = `${downloads}/latest.json`;
	const cli = {
		schemaVersion: 1,
		version: "0.45.527",
		sourceSha: "a".repeat(40),
	};
	const cliManifest = `${downloads}/releases/${cli.version}/manifest.json`;
	const stable = {
		schemaVersion: 1,
		version: "0.1.123",
		sourceSha: "b".repeat(40),
	};
	const stableUrl = `${downloads}/desktop/latest.json`;
	const stableManifest = `${downloads}/desktop/releases/${stable.version}/manifest.json`;
	const current = {
		schemaVersion: 1,
		version: "0.1.123-nightly.20261217.7",
		sourceSha: "4795e4febd59fcbc783f8ff216d7b3e24ad56f8c",
	};
	const old = {
		...current,
		version: "0.1.123-nightly.20261217.6",
		sourceSha: "6".repeat(40),
	};
	const manifestUrlFor = (version: string) =>
		`${base}/releases/${version}/manifest.json`;
	const run = fakeBrowserRun();
	let browserCalls = 0;
	run.binding.quickAction = async () => {
		browserCalls++;
		return Response.json({ success: true, result: JSON.stringify(old) });
	};
	const tools = turn(memoryStore(), run).tools;
	const gates = {
		approvalRequired: false,
		hostnamePolicies: [],
		enforceTakeover: async () => {},
		onEgressDenied: async () => {},
		consumeBudget: () => {
			throw new BrowserBudgetExceededError({
				day: "2026-12-18",
				limit: 50,
				remaining: 0,
				used: 50,
			});
		},
		retain: async (result: unknown) => result,
	};
	const read = (url = latestUrl, overrides: Partial<typeof gates> = {}) =>
		governBrowserTools(tools, { ...gates, ...overrides }).browser_markdown!
			.execute!({ url } as never, {} as never);

	const realFetch = globalThis.fetch;
	const requests: URL[] = [];
	let latest = current;
	let cached = false;
	try {
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				requests.push(url);
				assert.equal(init?.cache, "no-store");
				assert.equal(init?.redirect, "manual");
				if (url.pathname === "/latest.json") {
					assert.ok(url.searchParams.get("_fresh"));
					return Response.json(
						{ ...cli, manifestUrl: cliManifest },
						{
							headers: {
								"cache-control": "public, max-age=300, must-revalidate",
							},
						},
					);
				}
				if (url.href === cliManifest) return Response.json(cli);
				if (url.pathname === "/desktop/latest.json") {
					assert.ok(url.searchParams.get("_fresh"));
					return Response.json(
						{ ...stable, manifestUrl: stableManifest, installerFormat: "dmg" },
						{ headers: { "cache-control": "no-store" } },
					);
				}
				if (url.href === stableManifest) return Response.json(stable);
				if (url.pathname === "/desktop/nightly/latest.json") {
					assert.ok(url.searchParams.get("_fresh"));
					return Response.json(
						{ ...latest, manifestUrl: manifestUrlFor(latest.version) },
						{
							headers: {
								"cache-control": "no-store",
								...(cached ? { age: "180", "cf-cache-status": "HIT" } : {}),
							},
						},
					);
				}
				assert.equal(url.href, manifestUrlFor(latest.version));
				return Response.json(current);
			},
			realFetch,
		);
		const result = (await read()) as Record<string, unknown>;
		assert.equal(result.status, "verified");
		assert.equal(result.version, current.version);
		assert.equal(result.sourceSha, current.sourceSha);
		assert.equal(result.manifestUrl, manifestUrlFor(current.version));

		const cliResult = (await read(cliUrl)) as Record<string, unknown>;
		assert.equal(cliResult.status, "verified");
		assert.equal(cliResult.version, cli.version);
		assert.equal(cliResult.sourceSha, cli.sourceSha);
		assert.equal(cliResult.manifestUrl, cliManifest);

		latest = old;
		const mismatch = (await read()) as Record<string, unknown>;
		assert.equal(mismatch.status, "unverified");
		assert.match(String(mismatch.reason), /manifest disagree/);
		assert.equal(mismatch.version, undefined);

		cached = true;
		const stale = (await read()) as Record<string, unknown>;
		assert.equal(stale.status, "unverified");
		assert.match(String(stale.reason), /cache-bypassing/);
		assert.equal(stale.version, undefined);
		assert.equal(requests.length, 7);
		assert.equal(new Set([0, 4, 6].map((i) => requests[i]?.search)).size, 3);

		const stableResult = (await read(stableUrl)) as Record<string, unknown>;
		assert.equal(stableResult.status, "verified");
		assert.equal(stableResult.version, stable.version);
		assert.equal(stableResult.sourceSha, stable.sourceSha);
		assert.equal(stableResult.manifestUrl, stableManifest);

		await assert.rejects(
			governBrowserTools(tools, { ...gates, hostnamePolicies: allowHttpbin })
				.browser_markdown!.execute!({ url: stableUrl } as never, {} as never),
			/Browser egress denied/,
		);
		for (const otherUrl of [
			"https://example.com/latest.json",
			`${downloads}/desktop/other/latest.json`,
		]) {
			const blocked = (await read(otherUrl)) as Record<string, unknown>;
			assert.equal(blocked.status, "browser_budget_exhausted");
		}
		assert.equal(browserCalls, 0);
		assert.equal(requests.length, 9);
	} finally {
		globalThis.fetch = realFetch;
	}
}

// Every gate still applies to the persistent browser_execute tool.
{
	scopes.clear();
	const run = fakeBrowserRun();
	const tools = turn(memoryStore(), run).tools;
	const calls: string[] = [];
	const gates = {
		approvalRequired: false,
		hostnamePolicies: [] as BrowserHostnamePolicy[],
		enforceTakeover: async () => void calls.push("takeover"),
		onEgressDenied: async () => void calls.push("egress-denied"),
		consumeBudget: () => void calls.push("budget"),
		retain: async (result: unknown) => result,
	};
	const call = (overrides: Partial<Parameters<typeof governBrowserTools>[1]>) =>
		governBrowserTools(tools, { ...gates, ...overrides }).browser_execute!
			.execute!({ code: "1" } as never, {} as never);

	await call({});
	assert.deepEqual(calls, ["takeover", "budget"]);
	assert.equal(run.created(), 1);

	// Without a session verdict (dynamic mode), hostname rules refuse it.
	calls.length = 0;
	await assert.rejects(
		call({ hostnamePolicies: allowHttpbin }),
		/Browser egress denied \(uninspectable_cdp\)/,
	);
	assert.deepEqual(calls, ["takeover", "egress-denied"]);

	// A persistent session enforcing the allowlist as guardrails allows it.
	calls.length = 0;
	await call({ hostnamePolicies: allowHttpbin, executeEgress: null });
	assert.deepEqual(calls, ["takeover", "budget"]);

	// Quick actions still check their URL per call.
	await assert.rejects(
		governBrowserTools(tools, {
			...gates,
			hostnamePolicies: allowHttpbin,
			executeEgress: null,
		}).browser_markdown!.execute!(
			{ url: "https://evil.test/" } as never,
			{} as never,
		),
		/Browser egress denied \(hostname_not_allowed: evil.test\)/,
	);

	await assert.rejects(
		call({
			consumeBudget: () => {
				throw new Error("browser_budget_exhausted");
			},
		}),
		/browser_budget_exhausted/,
	);
	{
		const seen: string[] = [];
		const result = (await call({
			consumeBudget: () => {
				throw new BrowserBudgetExceededError({
					day: "2026-12-13",
					limit: 50,
					remaining: 0,
					used: 50,
				});
			},
			onBudgetExhausted: (name, usage) =>
				void seen.push(`${name}:${usage.used}/${usage.limit}`),
		})) as Record<string, unknown>;
		assert.equal(result.status, "browser_budget_exhausted");
		assert.equal(result.budget, "tedi_daily_browser_calls");
		assert.equal(result.cause, "daily_limit_spent");
		assert.equal(result.resetsAt, "2026-12-14T00:00:00.000Z");
		assert.deepEqual(seen, ["browser_execute:50/50"]);
		assert.equal(run.created(), 1);
	}
	await assert.rejects(
		call({
			enforceTakeover: async () => {
				throw new Error("Browser session is paused for approval a-1.");
			},
		}),
		/paused for approval/,
	);
	assert.equal(run.created(), 1);
	assert.equal(
		(
			governBrowserTools(tools, { ...gates, approvalRequired: true })
				.browser_execute as { needsApproval?: boolean }
		).needsApproval,
		true,
	);

	// A tab handle cannot move a denied session past the egress or takeover gate.
	const click = (
		overrides: Partial<Parameters<typeof governBrowserTools>[1]>,
	) =>
		governBrowserTools(tools, { ...gates, ...overrides }).browser_click!
			.execute!({ tabId: "tab-1", selector: "#submit" } as never, {} as never);
	calls.length = 0;
	await assert.rejects(
		click({ hostnamePolicies: allowHttpbin }),
		/uninspectable_cdp/,
	);
	assert.deepEqual(calls, ["takeover", "egress-denied"]);
	await assert.rejects(
		click({
			executeEgress: null,
			enforceTakeover: async () => {
				throw new Error("paused for approval");
			},
		}),
		/paused for approval/,
	);
	// Guardrails enforce the allowlist; a disallowed URL never opens a tab.
	await assert.rejects(
		governBrowserTools(tools, {
			...gates,
			hostnamePolicies: allowHttpbin,
			executeEgress: null,
		}).browser_open!.execute!(
			{ url: "https://evil.test/" } as never,
			{} as never,
		),
		/Browser egress denied \(hostname_not_allowed: evil.test\)/,
	);
	assert.equal(run.created(), 1);
}

// The plain tools run through each mode's own connector: `cdp` in a dynamic
// session, which they must keep alive past the opening run, and `browser` in
// a persistent one. Page text and errors reach the model fenced.
for (const mode of ["dynamic", "persistent"] as const) {
	const sent: string[] = [];
	const reply = async (input: {
		method: string;
		params?: { expression?: string };
	}) => {
		sent.push(input.method);
		if (input.method === "Target.createTarget") return { targetId: "TAB-1" };
		if (input.method !== "Runtime.evaluate") return {};
		return {
			result: {
				value: input.params?.expression?.includes("summary()")
					? '{"title":"Form"}'
					: true,
			},
		};
	};
	const attachToTarget = async () => ({ sessionId: "page-1" });
	const connector =
		mode === "dynamic"
			? {
					cdp: {
						send: reply,
						attachToTarget,
						startSession: async () => void sent.push("startSession"),
					},
				}
			: { browser: { cdp: reply, attachToTarget } };
	let failure: string | undefined;
	const tools = browserInteractionTools(
		{
			browser_execute: {
				execute: async ({ code }: { code: string }) =>
					failure
						? { status: "error", error: failure }
						: {
								status: "completed",
								result: await new Function(
									...Object.keys(connector),
									`return (${code})()`,
								)(...Object.values(connector)),
							},
			},
		} as never,
		mode,
	);
	const open = () =>
		tools.browser_open!.execute!(
			{ url: "https://example.com/form" },
			{} as never,
		) as Promise<{ tabId: string; page: string }>;
	const opened = await open();
	assert.equal(opened.tabId, "TAB-1");
	assert.equal(
		opened.page,
		'<<<external_browser>>>\n{"title":"Form"}\n<<<end_external_browser>>>',
	);
	assert.equal(sent.includes("startSession"), mode === "dynamic");
	failure = "net::ERR_NAME_NOT_RESOLVED";
	await assert.rejects(
		open(),
		/<<<external_browser>>>\nnet::ERR_NAME_NOT_RESOLVED/,
	);
}

// browser_session_close ends the session and its takeover gate; the next
// call starts a fresh browser and says so. Status never exposes ids.
{
	scopes.clear();
	const store = memoryStore();
	const run = fakeBrowserRun();
	const events: BrowserSessionLifecycleEvent[] = [];
	const session = turn(store, run, {
		events,
		hostnamePolicies: allowHttpbin,
	});
	let gateCleared = 0;
	const tools = browserSessionTools(
		() => session,
		() => policy,
		async () => void gateCleared++,
	);
	await execute(session);
	assert.deepEqual(
		await tools.browser_session_close!.execute!({}, {} as never),
		{
			closed: true,
		},
	);
	assert.equal(gateCleared, 1);
	assert.equal(run.alive.size, 0);
	const next = await execute(session);
	assert.ok(restarted(next));
	assert.deepEqual(kinds(events), ["opened", "closed", "restarted"]);
	const status = await tools.browser_session_status!.execute!({}, {} as never);
	assert.deepEqual(status, {
		mode: "persistent",
		name: "research",
		keepAliveMs: 300_000,
		egress: "guardrails",
		allowedDomains: ["*.example.com", "httpbin.org"],
		open: true,
		login: null,
	});
}

// Ledger rows: one reused row per run and session; closes are distinct.
{
	const turnIds = { tediId: "tedi-1", runId: "run-1", conversationId: "c-1" };
	const reused = browserSessionRuntimeEvent(
		{
			kind: "reused",
			name: "research",
			sessionId: "session-1",
			allowedDomains: null,
		},
		turnIds,
		new Date(0),
	);
	assert.equal(reused.id, "run-1:browser-session:reused:session-1");
	assert.equal(reused.kind, "browser.session.reused");
	assert.deepEqual(reused.payload, {
		name: "research",
		sessionId: "session-1",
		allowedDomains: null,
	});
	const closed = browserSessionRuntimeEvent(
		{ kind: "closed", name: "research", reason: "tedi_request" },
		turnIds,
		new Date(5),
	);
	assert.equal(closed.id, "run-1:browser-session:closed:research:5");
	assert.equal(closed.kind, "browser.session.closed");
}

// browser_execute's description leads with the Tedix usage note in both
// session modes, keeping the SDK's own description after it. Dynamic mode
// also lists the exact connector calls.
{
	const store = memoryStore();
	const run = fakeBrowserRun();
	const text = (description: unknown) => {
		assert.equal(typeof description, "string");
		return description as string;
	};
	const persistent = text(turn(store, run).tools.browser_execute!.description);
	const dynamic = text(
		createTediBrowserSession({
			ctx: {
				storage: store,
				exports: { CodemodeRuntime: class {} },
				facets: { get: () => ({}) },
			} as unknown as DurableObjectState,
			browser: run.binding as never,
			loader: {} as WorkerLoader,
			policy: undefined,
			store,
		}).tools.browser_execute!.description,
	);
	for (const description of [persistent, dynamic]) {
		assert.ok(description.startsWith(BROWSER_EXECUTE_USAGE_HEADING));
		for (const call of [
			"browser_markdown({ url })",
			"browser_extract({ url, prompt, schema })",
			'request_browser_takeover({ reason: "login", note })',
			"browser_session_close",
		]) {
			assert.ok(description.includes(call), call);
		}
	}
	for (const call of [
		"cdp.send({ method, params, sessionId })",
		"cdp.attachToTarget({ targetId })",
		'method: "Target.createTarget"',
		'method: "Page.navigate"',
		'method: "Runtime.evaluate"',
	]) {
		assert.ok(dynamic.includes(call), call);
	}
	assert.ok(persistent.endsWith("\n\nbrowser"));
	assert.ok(!persistent.includes("cdp.send"));
	assert.ok(dynamic.includes("cdp.startSession()"));
	assert.ok(dynamic.includes("## Available connectors"));
}
