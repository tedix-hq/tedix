import assert from "node:assert/strict";
import type { GuestTurnLearnInput } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { PERSONAL_ACCOUNT_HOME_CHAT_ONLY } from "@tedix/api-contract/schemas/personal-resource-delegations";
import type { PersonalAgentClient } from "@tedix/auth/personal-agent-client";
import { tool } from "ai";
import * as z from "zod";
import { guestToolCatalog } from "./guest-tool-catalog";
import { guestToolRun, guestTurnLearn } from "./guest-turn";
import type { GuestTurnHost } from "./guest-turn-host";
import {
	createPoppyAgentAiTools,
	POPPY_CALL_TOOL_NAME,
	POPPY_DISCOVER_TOOL_NAME,
} from "./poppy-agent-tools";

const learned: string[] = [];
let toolCalls = 0;
const host: GuestTurnHost = {
	ensureIdentity: async () => {},
	getPlatformClient: async () => {
		toolCalls++;
		return null;
	},
	getMcpRuntime: async () => {
		toolCalls++;
		return null;
	},
	getGuestBrowserTools: () => ({}),
	scheduleGuestReminder: async () => {
		throw new Error("Unexpected reminder");
	},
	getPoppyAgentTools: () => ({}),
	dispatchTurnMemoryEffects: async (input) => {
		learned.push(input.runId);
	},
};
const turn: GuestTurnLearnInput = {
	tediId: "tedi-1",
	organizationId: "org-1",
	trust: "trusted",
	senderUserId: "ana",
	tediOwnerUserId: "ana",
	workspaceId: "ws-1",
	conversationId: "conv-1",
	othersCanOpen: false,
	turnId: "turn-1",
	userText: "Remember that the review moved to Thursday.",
	replyText: "Noted.",
	steps: [{ tool: "read_skill", ok: true }],
};

// A personal tedi learns from its owner's private workspace and nowhere else;
// an organization tedi learns only from a workspace private to the sender.
assert.deepEqual(await guestTurnLearn.call(host, turn), { accepted: true });
assert.deepEqual(learned, ["tedi-1:guest:turn-1"]);
for (const refused of [
	{ ...turn, othersCanOpen: true },
	{ ...turn, senderUserId: "ben" },
	{ ...turn, trust: "untrusted" as const },
	{ ...turn, tediOwnerUserId: null, othersCanOpen: true },
]) {
	const result = await guestTurnLearn.call(host, refused);
	assert.equal(result.accepted, false);
}
assert.equal(
	(await guestTurnLearn.call(host, { ...turn, tediOwnerUserId: null }))
		.accepted,
	true,
);
assert.equal(learned.length, 2);

// A turn nobody signed in for gets no catalog and every run refused, and a
// shared workspace never reaches the tedi's connected accounts.
toolCalls = 0;
const untrusted = { ...turn, trust: "untrusted" as const };
const catalog = await guestToolCatalog.call(host, untrusted);
assert.deepEqual(
	[catalog.skills, catalog.namespaces, catalog.tools],
	[[], [], []],
);
for (const refused of [
	{ ...untrusted, tool: "read_skill", args: { slug: "a" } },
	{ ...untrusted, tool: "mail.send_message" },
	{ ...turn, othersCanOpen: true, tool: "mail.send_message" },
])
	assert.equal((await guestToolRun.call(host, refused)).status, "refused");
assert.equal(toolCalls, 0);

const usage = { groups: [{ costUsd: 12.34 }], credits: [{ credits: 56 }] };
const usageHost: GuestTurnHost = {
	...host,
	getMcpRuntime: async () => ({
		executeTool: async (_name, _args, options) =>
			options?.resultAudience === "machine"
				? usage
				: { __tedix_truncated: true },
	}),
};
assert.deepEqual(
	await guestToolRun.call(usageHost, {
		...turn,
		tediOwnerUserId: null,
		tool: "tedix.get_agent_usage",
		args: { period: "7d" },
	}),
	{ status: "ok", result: usage },
);

// A personal account refused outside Home chat points the person to Home chat.
const personalRefusal = await guestToolRun.call(
	{
		...host,
		getMcpRuntime: async () => ({
			executeTool: async () => {
				throw new Error(
					`Connection credential lookup failed (status 403): ${PERSONAL_ACCOUNT_HOME_CHAT_ONLY}, or through a resource the owner shared with this run.`,
				);
			},
		}),
	},
	{ ...turn, tool: "google_gmail_tedix.search_threads", args: {} },
);
assert.equal(personalRefusal.status, "refused");
assert.match(
	personalRefusal.status === "refused" ? personalRefusal.reason : "",
	/ask the same question in Home chat/,
);

// Without the tedi's Poppy identity the same names stay unavailable.
assert.deepEqual(
	(await guestToolCatalog.call(host, { ...turn, query: "poppy" })).tools,
	[],
);
assert.equal(
	(
		await guestToolRun.call(host, {
			...turn,
			tool: POPPY_DISCOVER_TOOL_NAME,
			args: { company: "company.example" },
		})
	).status,
	"refused",
);

// A tedi with its Poppy signing key lists and runs the same two tools a Home
// turn gets; the guest path validates arguments before the signed call.
const poppyClient = {
	discoverCompany: async () => ({
		protocolVersion: "1.0",
		audience: "https://company.example",
		mcpUrl: "https://company.example/mcp",
		agentUrl: "https://company.example/poppy",
		tasksUrl: "https://company.example/tasks",
	}),
	call: async () =>
		new Response(JSON.stringify({ reply: "seller reply" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		}),
} as unknown as PersonalAgentClient;
const poppyHost: GuestTurnHost = {
	...host,
	getPoppyAgentTools: () =>
		createPoppyAgentAiTools({
			enabled: true,
			db: {} as never,
			masterKey: undefined,
			apiBaseUrl: "https://api.tedix.test",
			tediId: "tedi-1",
			slug: "amber-otter",
			loadClient: async () => poppyClient,
		}),
};

const poppyCatalog = await guestToolCatalog.call(poppyHost, {
	...turn,
	query: "poppy",
});
assert.deepEqual(
	poppyCatalog.tools.map((tool) => tool.name),
	[POPPY_DISCOVER_TOOL_NAME, POPPY_CALL_TOOL_NAME],
);
const described = await guestToolCatalog.call(poppyHost, {
	...turn,
	describe: POPPY_CALL_TOOL_NAME,
});
assert.equal(described.tools[0]?.name, POPPY_CALL_TOOL_NAME);
assert.equal(typeof described.tools[0]?.inputSchema, "object");
const namespaces = await guestToolCatalog.call(poppyHost, turn);
assert.deepEqual(namespaces.namespaces, [
	{ name: "cron", tools: 1 },
	{ name: "poppy", tools: 2 },
]);

const browser = tool({
	inputSchema: z.object({ code: z.string() }),
	execute: async ({ code }) => ({ title: "Destination", code }),
});
const scrape = tool({
	inputSchema: z.object({ url: z.string(), selectors: z.array(z.string()) }),
	execute: async ({ url, selectors }) => {
		assert.equal(url, "https://example.com");
		assert.deepEqual(selectors, [
			'h1, [role=heading][aria-level="1"]',
			"title",
		]);
		return [
			{ selector: selectors[0], results: [] },
			{ selector: "title", results: [{ text: "Example Domain" }] },
		];
	},
});
const reminderAt = new Date(Date.now() + 60_000).toISOString();
let reminderSession: string | undefined;
const nativeHost: GuestTurnHost = {
	...host,
	getGuestBrowserTools: () => ({
		browser_execute: browser,
		browser_scrape: scrape,
	}),
	scheduleGuestReminder: async (input, sessionKey, reminder) => {
		if (input.action === "remove") {
			assert.equal(sessionKey, reminderSession);
			assert.equal(input.id, "reminder-1");
			return { ok: true, removed: true };
		}
		assert.equal(input.action, "add");
		assert.deepEqual(input.job?.schedule, { kind: "at", at: reminderAt });
		assert.match(input.job?.message ?? "", /Check the agenda/);
		assert.match(sessionKey, /^workspace-reminder:[0-9a-f]{64}$/);
		assert.deepEqual(reminder, {
			userId: turn.senderUserId,
			text: "Check the agenda",
		});
		reminderSession = sessionKey;
		return { ok: true, created: { id: "reminder-1" } };
	},
};
const browserCall = {
	...turn,
	tool: "browser_execute",
	args: { code: "browser flow" },
};
assert.equal(
	(
		await guestToolCatalog.call(nativeHost, {
			...turn,
			describe: browserCall.tool,
		})
	).tools[0]?.name,
	browserCall.tool,
);
assert.deepEqual(await guestToolRun.call(nativeHost, browserCall), {
	status: "ok",
	result: { title: "Destination", code: "browser flow" },
});
const scrapeCall = {
	...turn,
	tool: "browser_scrape",
	args: {
		url: "https://example.com",
		selectors: ['h1, [role=heading][aria-level="1"]', "title"],
	},
};
assert.deepEqual(await guestToolRun.call(nativeHost, scrapeCall), {
	status: "ok",
	result: [
		{ selector: 'h1, [role=heading][aria-level="1"]', results: [] },
		{ selector: "title", results: [{ text: "Example Domain" }] },
	],
});
assert.equal(
	(await guestToolRun.call(nativeHost, { ...scrapeCall, othersCanOpen: true }))
		.status,
	"refused",
);
const askBrowserHost: GuestTurnHost = {
	...nativeHost,
	getGuestBrowserTools: () => ({
		browser_execute: { ...browser, needsApproval: true },
		browser_scrape: { ...scrape, needsApproval: true },
	}),
};
assert.deepEqual(await guestToolRun.call(askBrowserHost, browserCall), {
	status: "browserApprovalRequired",
});
assert.deepEqual(await guestToolRun.call(askBrowserHost, scrapeCall), {
	status: "browserApprovalRequired",
});
assert.deepEqual(
	await guestToolRun.call(askBrowserHost, {
		...browserCall,
		browserApprovalId: crypto.randomUUID(),
	}),
	{ status: "ok", result: { title: "Destination", code: "browser flow" } },
);
assert.deepEqual(
	await guestToolRun.call(nativeHost, {
		...turn,
		tool: "cron",
		args: {
			action: "add",
			job: {
				schedule: { kind: "at", at: reminderAt },
				message: "Check the agenda",
			},
		},
	}),
	{ status: "ok", result: { ok: true, created: { id: "reminder-1" } } },
);
assert.deepEqual(
	await guestToolRun.call(nativeHost, {
		...turn,
		tool: "cron",
		args: { action: "remove", id: "reminder-1" },
	}),
	{ status: "ok", result: { ok: true, removed: true } },
);

const poppyRun = await guestToolRun.call(poppyHost, {
	...turn,
	tool: POPPY_CALL_TOOL_NAME,
	args: {
		company: "company.example",
		surface: "conversations",
		text: "find widgets on example-shop",
	},
});
assert.equal(poppyRun.status, "ok");
if (poppyRun.status === "ok") {
	const result = poppyRun.result as { status: number; body: string };
	assert.equal(result.status, 200);
	assert.ok(result.body.includes("seller reply"));
}
assert.equal(
	(
		await guestToolRun.call(poppyHost, {
			...turn,
			tool: POPPY_DISCOVER_TOOL_NAME,
			args: {},
		})
	).status,
	"refused",
);
