import { strict as assert } from "node:assert";
import type { BrowserHostnamePolicy } from "@tedix/api-contract/schemas/tedi-browser-policy";
import type {
	Browser,
	ListableBrowserSessionStore,
	StoredBrowserSession,
} from "agents/browser";
import type { ToolSet } from "ai";
import { z } from "zod";
import { BrowserBudgetExceededError } from "./browser-budget-store-do";
import { browserInteractionTools } from "./browser-interaction-tools";
import {
	type BrowserLaunchMarkerStore,
	type BrowserSessionLifecycleEvent,
	browserSessionRuntimeEvent,
	browserSessionTools,
	createTediBrowserSession,
} from "./browser-session";
import {
	BROWSER_RESTARTED_NOTE,
	SDK_RESTARTED_NOTICE,
} from "./browser-session-usage";
import {
	governBrowserTools,
	type BrowserToolGates,
} from "./browser-tool-gates";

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
	return { binding, alive, launches };
}

const policy = {
	mode: "persistent" as const,
	name: "research",
	keepAliveMs: 300_000,
};

function browserFixture() {
	const store = memoryStore();
	const run = fakeBrowserRun();
	const events: BrowserSessionLifecycleEvent[] = [];
	let previousSessionId: string | undefined;

	// The SDK reports a restart when the same scope gets a replacement browser.
	const persistentTool = (({ browser }: { browser: Browser }) => ({
		inputSchema: z.object({ code: z.string() }),
		execute: async () => {
			const { sessionId } = await browser.resolve();
			const restarted = previousSessionId && previousSessionId !== sessionId;
			previousSessionId = sessionId;
			return {
				result: sessionId,
				...(restarted ? { notice: SDK_RESTARTED_NOTICE } : {}),
			};
		},
	})) as never;

	const turn = (hostnamePolicies?: BrowserHostnamePolicy[]) =>
		createTediBrowserSession({
			ctx: {} as DurableObjectState,
			browser: run.binding as never,
			loader: {} as WorkerLoader,
			policy,
			hostnamePolicies,
			store,
			launchMarkers: store,
			onLifecycle: (event) => void events.push(event),
			persistentTool,
		});
	return { run, turn, events };
}

const call = (tools: ToolSet, name: string, input: unknown = {}) =>
	tools[name]!.execute!(input as never, {} as never);
const execute = async (tools: ToolSet) =>
	(await call(tools, "browser_execute", { code: "1" })) as {
		result: string;
		notice?: string;
	};

const kinds = (events: BrowserSessionLifecycleEvent[]) =>
	events.map((event) => event.kind);

const allowHttpbin = [
	{ allowedHostnames: ["httpbin.org", "*.example.com"], deniedHostnames: [] },
];
const defaultGates: BrowserToolGates = {
	requiresApproval: () => false,
	hostnamePolicies: [],
	enforceTakeover: async () => {},
	onEgressDenied: async () => {},
	consumeBudget: () => {},
	retain: async (result) => result,
};

const spentBudget = () => {
	throw new BrowserBudgetExceededError({
		day: "2026-12-18",
		limit: 50,
		remaining: 0,
		used: 50,
	});
};

// Fresh turn objects reattach through durable storage, but dead browsers and
// browsers launched under obsolete guardrails must be replaced.
{
	const { run, turn, events } = browserFixture();
	const executeTurn = (hostnamePolicies: BrowserHostnamePolicy[]) => {
		const session = turn(hostnamePolicies);
		return execute(
			governBrowserTools(session.tools, {
				...defaultGates,
				hostnamePolicies,
				executeEgress: session.executeEgress,
			}),
		);
	};
	const first = await executeTurn(allowHttpbin);
	assert.deepEqual(await executeTurn(allowHttpbin), first);
	assert.equal(first.notice, undefined);

	run.alive.clear();
	const recovered = await executeTurn(allowHttpbin);
	assert.notEqual(recovered.result, first.result);
	assert.ok(recovered.notice?.startsWith(BROWSER_RESTARTED_NOTE));

	const narrowed = [{ allowedHostnames: ["httpbin.org"], deniedHostnames: [] }];
	const replacement = await executeTurn(narrowed);
	assert.deepEqual([...run.alive], [replacement.result]);
	const original = {
		guardrails: { allowedDomains: ["*.example.com", "httpbin.org"] },
	};
	assert.deepEqual(run.launches, [
		original,
		original,
		{ guardrails: { allowedDomains: ["httpbin.org"] } },
	]);
	assert.deepEqual(kinds(events), [
		"opened",
		"reused",
		"restarted",
		"closed",
		"restarted",
	]);
	assert.deepEqual(events[3], {
		kind: "closed",
		name: policy.name,
		sessionId: recovered.result,
		reason: "egress_changed",
	});
}

// Allowlisted release pointers work at zero allowance and never fall back to Browser Run.
{
	const downloads = "https://downloads.tedix.dev";
	const releases = (
		[
			["", "0.45.527", "a", "public, max-age=300, must-revalidate"],
			["/desktop", "0.1.123", "b", "no-store"],
			["/desktop/nightly", "0.1.123-nightly.20261217.7", "c", "no-store"],
		] as const
	).map(([path, version, sha, cacheControl]) => ({
		latestUrl: `${downloads}${path}/latest.json`,
		manifestUrl: `${downloads}${path}/releases/${version}/manifest.json`,
		manifest: { schemaVersion: 1, version, sourceSha: sha.repeat(40) },
		cacheControl,
	}));
	const { run, turn } = browserFixture();
	let browserCalls = 0;
	run.binding.quickAction = async () => {
		browserCalls++;
		return Response.json({ success: true, result: "" });
	};
	const { tools } = turn();
	const read = (url: string, hostnamePolicies: BrowserHostnamePolicy[] = []) =>
		call(
			governBrowserTools(tools, {
				...defaultGates,
				hostnamePolicies,
				consumeBudget: spentBudget,
			}),
			"browser_markdown",
			{ url },
		);

	const realFetch = globalThis.fetch;
	const requests: { url: URL; init?: RequestInit }[] = [];
	const responses = new Map<string, Response>();
	try {
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				requests.push({ url, init });
				return (
					responses.get(`${url.origin}${url.pathname}`) ??
					new Response(null, { status: 404 })
				);
			},
			realFetch,
		);
		for (const { latestUrl, manifestUrl, manifest, cacheControl } of releases) {
			responses.set(
				latestUrl,
				Response.json(
					{ ...manifest, manifestUrl },
					{
						headers: { "cache-control": cacheControl },
					},
				),
			);
			responses.set(manifestUrl, Response.json(manifest));
			assert.partialDeepStrictEqual(await read(latestUrl), {
				status: "verified",
				version: manifest.version,
				sourceSha: manifest.sourceSha,
				manifestUrl,
			});
		}

		const { latestUrl, manifestUrl, manifest } = releases[2]!;
		responses.set(
			manifestUrl,
			Response.json({ ...manifest, sourceSha: "d".repeat(40) }),
		);
		for (const [extraHeaders, reason] of [
			[{}, /manifest disagree/],
			[{ age: "180", "cf-cache-status": "HIT" }, /cache-bypassing/],
		] as const) {
			responses.set(
				latestUrl,
				Response.json(
					{ ...manifest, manifestUrl },
					{
						headers: { "cache-control": "no-store", ...extraHeaders },
					},
				),
			);
			const result = (await read(latestUrl)) as {
				status: string;
				reason: string;
				version?: string;
			};
			assert.equal(result.status, "unverified");
			assert.match(result.reason, reason);
			assert.equal(result.version, undefined);
		}

		const freshKeys = new Set<string>();
		for (const { url, init } of requests) {
			assert.partialDeepStrictEqual(init, {
				cache: "no-store",
				redirect: "manual",
			});
			if (!url.pathname.endsWith("/latest.json")) continue;
			const key = url.searchParams.get("_fresh");
			assert.ok(key);
			assert.ok(
				!freshKeys.has(key),
				"each mutable pointer read gets a fresh URL",
			);
			freshKeys.add(key);
		}

		requests.length = 0;
		await assert.rejects(
			read(latestUrl, allowHttpbin),
			/Browser egress denied/,
		);
		for (const otherUrl of [
			"https://example.com/latest.json",
			`${downloads}/desktop/other/latest.json`,
		]) {
			assert.partialDeepStrictEqual(await read(otherUrl), {
				status: "browser_budget_exhausted",
			});
		}
		assert.equal(browserCalls, 0);
		assert.deepEqual(requests, []);
	} finally {
		globalThis.fetch = realFetch;
	}
}

// Budget and egress checks block execution, including when a caller already has a tab.
{
	const { run, turn } = browserFixture();
	const denylist = [
		{ allowedHostnames: [], deniedHostnames: ["admin.example.com"] },
	];
	const session = turn(denylist);
	const govern = (overrides: Partial<BrowserToolGates>) =>
		governBrowserTools(session.tools, {
			...defaultGates,
			consumeBudget: spentBudget,
			...overrides,
		});
	await assert.rejects(
		execute(govern({ executeEgress: session.executeEgress })),
		/Browser egress denied \(uninspectable_cdp\)/,
	);

	const tab = { tabId: "tab-1", selector: "#submit" };
	await assert.rejects(
		call(govern({ hostnamePolicies: allowHttpbin }), "browser_click", tab),
		/uninspectable_cdp/,
	);
	await assert.rejects(
		call(
			govern({
				executeEgress: null,
				enforceTakeover: async () => {
					throw new Error("paused for approval");
				},
			}),
			"browser_click",
			tab,
		),
		/paused for approval/,
	);

	// Even with launch guardrails, refuse a forbidden URL before opening a tab.
	await assert.rejects(
		call(
			govern({ hostnamePolicies: allowHttpbin, executeEgress: null }),
			"browser_open",
			{
				url: "https://evil.test/",
			},
		),
		/Browser egress denied \(hostname_not_allowed: evil.test\)/,
	);

	const seen: string[] = [];
	const budgeted = govern({
		requiresApproval: () => true,
		onBudgetExhausted: (name, usage) =>
			void seen.push(`${name}:${usage.used}/${usage.limit}`),
	});
	assert.equal(budgeted.browser_execute!.needsApproval, true);
	assert.partialDeepStrictEqual(await execute(budgeted), {
		status: "browser_budget_exhausted",
		budget: "tedi_daily_browser_calls",
		cause: "daily_limit_spent",
		resetsAt: "2026-12-19T00:00:00.000Z",
	});
	assert.deepEqual(seen, ["browser_execute:50/50"]);
	assert.deepEqual(run.launches, []);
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
		call(tools, "browser_open", { url: "https://example.com/form" });
	const opened = await open();
	assert.partialDeepStrictEqual(opened, {
		tabId: "TAB-1",
		page: '<<<external_browser>>>\n{"title":"Form"}\n<<<end_external_browser>>>',
	});
	assert.equal(sent.includes("startSession"), mode === "dynamic");
	if (mode === "dynamic") {
		failure = "net::ERR_NAME_NOT_RESOLVED";
		await assert.rejects(
			open(),
			/<<<external_browser>>>\nnet::ERR_NAME_NOT_RESOLVED/,
		);
	}
}

// browser_session_close ends the session and its takeover gate; the next
// call starts a fresh browser and says so. Status never exposes ids.
{
	const { run, turn, events } = browserFixture();
	const session = turn(allowHttpbin);
	let gateCleared = 0;
	const tools = browserSessionTools(
		() => session,
		() => policy,
		async () => void gateCleared++,
	);
	const first = await execute(session.tools);
	assert.deepEqual(await call(tools, "browser_session_close"), {
		closed: true,
	});
	assert.equal(gateCleared, 1);
	assert.equal(run.alive.size, 0);
	const next = await execute(session.tools);
	assert.notEqual(next.result, first.result);
	assert.ok(next.notice?.startsWith(BROWSER_RESTARTED_NOTE));
	assert.deepEqual(kinds(events), ["opened", "closed", "restarted"]);
	const status = await call(tools, "browser_session_status");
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
	const reused = {
		kind: "reused",
		name: "research",
		sessionId: "session-1",
		allowedDomains: null,
	} as const;
	const closed = {
		kind: "closed",
		name: "research",
		reason: "tedi_request",
	} as const;
	const id = (event: BrowserSessionLifecycleEvent, time: number) =>
		browserSessionRuntimeEvent(event, turnIds, new Date(time)).id;
	assert.equal(id(reused, 0), id(reused, 1));
	assert.notEqual(id(reused, 0), id({ ...reused, sessionId: "session-2" }, 0));
	assert.notEqual(id(closed, 0), id(closed, 1));
}
