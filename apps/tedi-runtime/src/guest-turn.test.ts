import assert from "node:assert/strict";
import {
	type GuestTurnLearnInput,
	MEMORY_READS_BELONG_TO_CHAT,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { PERSONAL_ACCOUNT_OWN_CHAT_ONLY } from "@tedix/api-contract/schemas/personal-resource-delegations";
import {
	buildCodeModeResultHandle,
	type CodeModeResultPageInput,
	readCodeModeResultPage,
	serializeCodeModeResultForHandle,
} from "@tedix/tedi-codemode-core/bounded-result";
import { tool } from "ai";
import * as z from "zod";
import { guestToolCatalog } from "./guest-tool-catalog";
import { guestToolRun, guestTurnLearn } from "./guest-turn";
import type { GuestTurnHost } from "./guest-turn-host";
import { POPPY_CALL_TOOL_NAME } from "./poppy-agent-tools";

let learned = 0;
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
	signWorkspaceViewer: async () => {
		throw new Error("Unexpected viewer signature");
	},
	getGuestBrowserTools: () => ({}),
	scheduleGuestReminder: async () => {
		throw new Error("Unexpected reminder");
	},
	getPoppyAgentTools: () => ({}),
	dispatchTurnMemoryEffects: async () => {
		learned++;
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

const untrusted = { ...turn, trust: "untrusted" as const };
const shared = { ...turn, othersCanOpen: true };
const organizationTurn = { ...turn, tediOwnerUserId: null };

for (const refused of [
	shared,
	{ ...turn, senderUserId: "ben" },
	untrusted,
	{ ...organizationTurn, othersCanOpen: true },
]) {
	assert.equal((await guestTurnLearn.call(host, refused)).accepted, false);
}
assert.equal(learned, 0);
for (const privateTurn of [turn, organizationTurn]) {
	const before: number = learned;
	assert.equal((await guestTurnLearn.call(host, privateTurn)).accepted, true);
	assert.equal(learned, before + 1);
}

// A turn nobody signed in for gets no catalog and every run refused, and a
// shared workspace never reaches the tedi's connected accounts.
const catalog = await guestToolCatalog.call(host, untrusted);
assert.deepEqual(
	[catalog.skills, catalog.namespaces, catalog.tools],
	[[], [], []],
);
for (const refused of [
	{ ...untrusted, tool: "read_skill", args: { slug: "a" } },
	{ ...shared, tool: "mail.send_message" },
])
	assert.equal((await guestToolRun.call(host, refused)).status, "refused");
assert.equal(toolCalls, 0);

// Skill discovery stays available in a shared workspace without opening connected accounts.
const skill = {
	id: "skill-1",
	slug: "release-notes",
	title: "Release notes",
	content: "Group updates by audience.",
};
const skillHost: GuestTurnHost = {
	...host,
	getPlatformClient: async () => ({
		findSkills: async (query) => ({
			entries: query === "release notes" ? [skill] : [],
		}),
		listSkillsForTedi: async () => {
			throw new Error("Unexpected catalog read");
		},
		getSkillForMcp: async ({ slug }) => ({
			entry: slug === skill.slug ? skill : null,
		}),
	}),
};
const found = await guestToolCatalog.call(skillHost, {
	...shared,
	query: "release notes",
});
assert.deepEqual(
	found.skills.map(({ slug }) => slug),
	["release-notes"],
);
const procedure = await guestToolRun.call(skillHost, {
	...shared,
	tool: "read_skill",
	args: { slug: "release-notes" },
});
assert.equal(procedure.status, "ok");
assert.match(JSON.stringify(procedure), /Group updates by audience/);
assert.equal(toolCalls, 0);

// Search can list a compact row whose exact definition must be read in pages.
const updateTool = {
	callable: "cms.content_update",
	authorized: true,
	parameters: {
		type: "object",
		properties: {
			body: { type: "string", description: "editor ".repeat(4_000) },
		},
	},
};
const hiddenTool = {
	...updateTool,
	callable: "cms.content_delete",
	authorized: false,
};
const storedDefinition = serializeCodeModeResultForHandle([updateTool]);
const handle = "guest-tool-definition";
let pagesRead = 0;
let failPage = false;
const connectedHost: GuestTurnHost = {
	...host,
	getMcpRuntime: async () => ({
		executeTool: async (name, args, options) => {
			assert.equal(options?.resultAudience, "machine");
			if (name === "tedix_mcp_search_tools") {
				assert.notEqual(args.includeParameters, true);
				return {
					results: [
						{ callable: updateTool.callable, authorized: true },
						hiddenTool,
					],
				};
			}
			assert.equal(name, "tedix_mcp_code");
			const code = String(args.code);
			if (code.includes(`discover.describe("${updateTool.callable}")`))
				return buildCodeModeResultHandle([updateTool], storedDefinition, {
					handle,
					expiresAt: "2026-12-31T18:00:00.000Z",
				});
			if (code.includes(`discover.describe("${hiddenTool.callable}")`))
				return [hiddenTool];
			const page = /discover\.read_result\((\{.+\})\)/.exec(code);
			assert.ok(page);
			const request: CodeModeResultPageInput = JSON.parse(page[1]!);
			pagesRead++;
			return failPage
				? { __tedix_truncated: true }
				: {
						result: JSON.stringify(
							readCodeModeResultPage(handle, storedDefinition, request),
						),
					};
		},
	}),
};
const connected = await guestToolCatalog.call(connectedHost, {
	...turn,
	query: "cms",
});
assert.deepEqual(
	connected.tools.map(({ name }) => name),
	[updateTool.callable],
);
const describeUpdate = { ...turn, describe: connected.tools[0]!.name };
const updateDetails = await guestToolCatalog.call(
	connectedHost,
	describeUpdate,
);
assert.deepEqual(updateDetails.tools[0]?.inputSchema, updateTool.parameters);
assert.ok(pagesRead > 1);
const hiddenDetails = await guestToolCatalog.call(connectedHost, {
	...turn,
	describe: hiddenTool.callable,
});
assert.deepEqual(hiddenDetails.tools, []);
failPage = true;
const unreadableDetails = await guestToolCatalog.call(
	connectedHost,
	describeUpdate,
);
assert.deepEqual(unreadableDetails.tools, []);
assert.match(
	unreadableDetails.refusal ?? "",
	/could not look up the tool details/,
);

const usage = { groups: [{ id: "w1" }], more: [{ count: 56 }] };
const usageHost: GuestTurnHost = {
	...host,
	signWorkspaceViewer: async () => "signed",
	getMcpRuntime: async () => ({
		executeTool: async (_name, _args, options) =>
			options?.resultAudience === "machine"
				? usage
				: { __tedix_truncated: true },
	}),
};
assert.deepEqual(
	await guestToolRun.call(usageHost, {
		...organizationTurn,
		tool: "tedix.list_work_items",
		args: { period: "7d" },
	}),
	{ status: "ok", result: usage },
);

// Work activity is counted for the person who sent the message. The proof goes
// beside the arguments, so nothing the model writes can name another viewer.
const activityCalls: unknown[] = [];
assert.equal(
	(
		await guestToolRun.call(
			{
				...host,
				signWorkspaceViewer: async (viewer) => JSON.stringify(viewer),
				getMcpRuntime: async () => ({
					executeTool: async (_name, args, options) => {
						activityCalls.push(args, options?.privateMeta);
						return {};
					},
				}),
			},
			{
				...organizationTurn,
				tool: "work.list_activity",
				args: { viewerSubject: "ben" },
			},
		)
	).status,
	"ok",
);
assert.deepEqual(activityCalls, [
	{ callable: "work.list_activity", args: { viewerSubject: "ben" } },
	{
		"tedix/workspace-viewer": JSON.stringify({
			organizationId: "org-1",
			tediId: "tedi-1",
			viewerSubject: "ana",
			workspaceId: "ws-1",
			conversationId: "conv-1",
		}),
	},
]);

// A failed activity read says why, but not that a hidden project exists.
for (const [thrown, shown] of [
	["BAD_REQUEST: No tedi has this name", /No tedi has this name/],
	["FORBIDDEN: Private review project", /^This report is not available here/],
] as const) {
	const failed = await guestToolRun.call(
		{
			...host,
			signWorkspaceViewer: async () => "signed",
			getMcpRuntime: async () => ({
				executeTool: async () => {
					throw new Error(thrown);
				},
			}),
		},
		{ ...organizationTurn, tool: "work.list_activity" },
	);
	assert.ok(failed.status === "error" && failed.notApplied);
	assert.match(failed.message, shown);
}

// The chat says so when the gateway used the sender's own account.
const personalRead = await guestToolRun.call(
	{
		...host,
		signWorkspaceViewer: async () => "signed",
		getMcpRuntime: async () => ({
			executeTool: async (_name, _args, options) => {
				options?.onPersonalAccounts?.(["google-gmail"]);
				return "threads";
			},
		}),
	},
	{ ...turn, tool: "google_gmail_tedix.search_threads" },
);
assert.deepEqual(personalRead, {
	status: "ok",
	result: "threads",
	personalRead: "Read your Gmail for this request",
});

// The gateway is asked to keep a draft's link apart only when the chat says so.
for (const privateDraftPreview of [true, undefined] as const) {
	const draftPreview = { site: "demo", url: "/?_preview=s", expiresAt: 1 };
	const shown = await guestToolRun.call(
		{
			...host,
			signWorkspaceViewer: async () => "signed",
			getMcpRuntime: async () => ({
				executeTool: async (_name, _args, options) => {
					if (options?.privateMeta?.["tedix/cmsDraftPreviewRequest"])
						options.onDraftPreview?.(draftPreview);
					return "made";
				},
			}),
		},
		{ ...turn, tool: "cms_demo.content_preview_url", privateDraftPreview },
	);
	assert.deepEqual(shown, {
		status: "ok",
		result: "made",
		...(privateDraftPreview ? { draftPreview } : {}),
	});
}

// A personal account the gateway keeps to its owner's chat is a refusal, not an error.
const personalRefusal = await guestToolRun.call(
	{
		...host,
		signWorkspaceViewer: async () => "signed",
		getMcpRuntime: async () => ({
			executeTool: async () => {
				throw new Error(
					`Connection credential lookup failed (status 403): ${PERSONAL_ACCOUNT_OWN_CHAT_ONLY}, or through a resource the owner shared with this run.`,
				);
			},
		}),
	},
	{ ...turn, tool: "google_gmail_tedix.search_threads" },
);
assert.equal(personalRefusal.status, "refused");

// A memory read the API turns away never ran, so nobody is told it may have.
const memoryRefusal = await guestToolRun.call(
	{
		...host,
		signWorkspaceViewer: async () => "signed",
		getMcpRuntime: async () => ({
			executeTool: async () => {
				throw new Error(`FORBIDDEN: ${MEMORY_READS_BELONG_TO_CHAT}`);
			},
		}),
	},
	{ ...turn, tool: "tedix.browse_memory" },
);
assert.equal(memoryRefusal.status, "refused");

// The gateway's sentence for a parked call becomes the chat's approval card.
const approvalId = "11111111-1111-4111-8111-111111111111";
const approvalUrl = `https://os.example.test/work?tab=needs-you&type=approvals&approval=${approvalId}`;
const parked = await guestToolRun.call(
	{
		...host,
		signWorkspaceViewer: async () => "signed",
		getMcpRuntime: async () => ({
			executeTool: async () => {
				throw new Error(
					`Human approval required. Request ${approvalId} (pending): ${approvalUrl}. Approving in Tedix OS runs this exact call once. No side effect was executed.`,
				);
			},
		}),
	},
	{ ...turn, tool: "mail.send_message" },
);
assert.ok(parked.status === "needsApproval");
assert.deepEqual([parked.approvalId, parked.url], [approvalId, approvalUrl]);

const describePoppy = { ...turn, describe: POPPY_CALL_TOOL_NAME };
const poppyCall = {
	...turn,
	tool: POPPY_CALL_TOOL_NAME,
	args: { company: "company.example", surface: "conversations" },
};
assert.deepEqual((await guestToolCatalog.call(host, describePoppy)).tools, []);
assert.equal((await guestToolRun.call(host, poppyCall)).status, "refused");

// Signing is covered in poppy-agent-tools.test.ts. This stand-in accepts any
// input so the guest path has to reject an invalid call before dispatch.
const poppyHost: GuestTurnHost = {
	...host,
	getPoppyAgentTools: () => ({
		[POPPY_CALL_TOOL_NAME]: tool({
			inputSchema: z.unknown(),
			execute: async () => "seller reply",
		}),
	}),
};

const described = await guestToolCatalog.call(poppyHost, describePoppy);
assert.ok(described.tools[0]?.inputSchema);
assert.equal(
	(await guestToolRun.call(poppyHost, { ...poppyCall, args: {} })).status,
	"refused",
);
assert.deepEqual(await guestToolRun.call(poppyHost, poppyCall), {
	status: "ok",
	result: "seller reply",
});

let browserRuns = 0;
const runBrowser = async (args: unknown) => {
	browserRuns++;
	return args;
};
const browserHost = (needsApproval: boolean): GuestTurnHost => ({
	...host,
	getGuestBrowserTools: () => ({
		browser_execute: tool({
			inputSchema: z.object({ code: z.string() }),
			needsApproval,
			execute: runBrowser,
		}),
		browser_scrape: tool({
			inputSchema: z.object({
				url: z.string(),
				selectors: z.array(z.string()),
			}),
			needsApproval,
			execute: runBrowser,
		}),
	}),
});
const browserCall = {
	...turn,
	tool: "browser_execute",
	args: { code: "browser flow" },
};
const scrapeCall = {
	...turn,
	tool: "browser_scrape",
	args: { url: "https://example.com", selectors: ["title"] },
};
const askBrowserHost = browserHost(true);
const openBrowserHost = browserHost(false);
const browserDescription = await guestToolCatalog.call(openBrowserHost, {
	...turn,
	describe: browserCall.tool,
});
assert.ok(browserDescription.tools[0]?.inputSchema);
for (const call of [browserCall, scrapeCall]) {
	assert.equal(
		(await guestToolRun.call(askBrowserHost, call)).status,
		"browserApprovalRequired",
	);
}
assert.equal(
	(
		await guestToolRun.call(openBrowserHost, {
			...scrapeCall,
			othersCanOpen: true,
		})
	).status,
	"refused",
);
assert.equal(browserRuns, 0);
assert.deepEqual(
	await guestToolRun.call(askBrowserHost, {
		...browserCall,
		browserApprovalId: crypto.randomUUID(),
	}),
	{ status: "ok", result: browserCall.args },
);
assert.deepEqual(await guestToolRun.call(openBrowserHost, scrapeCall), {
	status: "ok",
	result: scrapeCall.args,
});

const handoffCall = {
	...turn,
	tool: "request_browser_takeover",
	args: { reason: "operator_takeover", note: "The test tab is ready." },
};
const handoffHost: GuestTurnHost = {
	...host,
	getGuestBrowserTools: ({ scope, viewer }) => {
		assert.equal(scope.conversationId, turn.conversationId);
		assert.equal(scope.senderUserId, turn.senderUserId);
		assert.equal(viewer, undefined);
		return {
			request_browser_takeover: tool({
				inputSchema: z.object({
					reason: z.literal("operator_takeover"),
					note: z.string(),
				}),
				execute: async () => ({ status: "approval_requested" }),
			}),
		};
	},
};
assert.ok(
	(
		await guestToolCatalog.call(handoffHost, {
			...turn,
			describe: handoffCall.tool,
		})
	).tools[0]?.inputSchema,
);
assert.deepEqual(await guestToolRun.call(handoffHost, handoffCall), {
	status: "ok",
	result: { status: "approval_requested" },
});
assert.equal(
	(
		await guestToolRun.call(handoffHost, {
			...handoffCall,
			othersCanOpen: true,
		})
	).status,
	"refused",
);

const reminderAt = new Date(Date.now() + 60_000).toISOString();
const reminderText = "Check the agenda";
let reminderSession: string | undefined;
const reminderHost: GuestTurnHost = {
	...host,
	scheduleGuestReminder: async (input, sessionKey, reminder) => {
		if (input.action === "remove") {
			assert.equal(sessionKey, reminderSession);
			assert.equal(input.id, "reminder-1");
			return { ok: true, removed: true };
		}
		assert.equal(input.action, "add");
		assert.deepEqual(input.job?.schedule, { kind: "at", at: reminderAt });
		assert.ok(input.job?.message?.includes(reminderText));
		assert.deepEqual(reminder, {
			userId: turn.senderUserId,
			text: reminderText,
		});
		reminderSession = sessionKey;
		return { ok: true };
	},
};
const addedReminder = await guestToolRun.call(reminderHost, {
	...turn,
	tool: "cron",
	args: {
		action: "add",
		job: { schedule: { kind: "at", at: reminderAt }, message: reminderText },
	},
});
assert.equal(addedReminder.status, "ok");
assert.ok(reminderSession);
assert.deepEqual(
	await guestToolRun.call(reminderHost, {
		...turn,
		tool: "cron",
		args: { action: "remove", id: "reminder-1" },
	}),
	{ status: "ok", result: { ok: true, removed: true } },
);

// Only the scheduler's own "nothing changed" answer is passed on as proof.
const missing = { ok: false, error: "No active reminder.", notApplied: true };
const removeMissing = {
	...turn,
	tool: "cron",
	args: { action: "remove", id: "missing" },
};
assert.deepEqual(
	await guestToolRun.call(
		{ ...host, scheduleGuestReminder: async () => missing },
		removeMissing,
	),
	{ status: "error", message: "No active reminder.", notApplied: true },
);
assert.deepEqual(
	await guestToolRun.call(
		{
			...host,
			scheduleGuestReminder: async () => {
				throw new Error("The connection closed.");
			},
		},
		removeMissing,
	),
	{ status: "error", message: "The connection closed." },
);
assert.deepEqual(
	await guestToolRun.call(
		{
			...host,
			getGuestBrowserTools: () => ({
				browser_execute: tool({
					inputSchema: z.object({ code: z.string() }),
					execute: async () => missing,
				}),
			}),
		},
		{ ...turn, tool: "browser_execute", args: { code: "x" } },
	),
	{ status: "error", message: "No active reminder." },
);
