import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { CardReviewConfig } from "@tedix/api-contract/schemas/os-card-review";
import type { WebMcpSpecTool } from "@tedix/webmcp-core/model-context";
import {
	setModelContextResolverForTests,
	setWebMcpInvocationObserver,
} from "@tedix/webmcp-core/registry";
import { toast } from "@/components/kumo/toast";

type Cell = string | number | boolean | null;
type Sheet = {
	id: string;
	title: string;
	revision: number;
	columns: string[];
	rows: Cell[][];
};

const api = vi.hoisted(() => ({
	outputs: {
		list: vi.fn(),
		get: vi.fn(),
		setSheetRange: vi.fn(),
		history: vi.fn(),
	},
	schedules: {
		list: vi.fn().mockResolvedValue({ items: [] }),
		runNow: vi.fn(),
		setPersonalAccess: vi.fn(),
	},
	decideDeckCard: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: api,
		attention: { decideDeckCard: api.decideDeckCard },
		userSettings: {
			getPreferences: vi
				.fn()
				.mockResolvedValue({ preferences: { timezone: "UTC" } }),
		},
		userProfile: {
			getMine: vi.fn().mockResolvedValue({ id: "fictional-reviewer" }),
		},
		learningFeedback: {
			model: vi.fn().mockResolvedValue({ config: { enabled: false } }),
			listInteractions: vi.fn().mockResolvedValue({ events: [] }),
			recordInteraction: vi
				.fn()
				.mockResolvedValue({ event: { id: "fictional-event" } }),
			correct: vi.fn().mockResolvedValue({}),
		},
	},
}));

vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { CardReviewApp } from "./card-review-app";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = "33333333-3333-4333-8333-333333333333";
const CARDS_ID = "44444444-4444-4444-8444-444444444444";
const RULES_ID = "55555555-5555-4555-8555-555555555555";

const config: CardReviewConfig = {
	version: 1,
	sources: [
		{
			label: "Social",
			workspaceId: WORKSPACE_ID,
			cardSheetPrefix: "Social cards ",
			maxRuns: 3,
			columns: {
				number: "#",
				type: "Type",
				source: "Source",
				who: "Who",
				why: "Why",
				draft: "Draft",
				useful: "Useful?",
				reason: "Reason",
				done: "Did it?",
			},
			doIt: "approve",
			rules: {
				sheetTitle: "Rules",
				idColumn: "Rule id",
				textColumn: "Rule",
				statusColumn: "Status",
			},
			channels: [
				{ label: "LinkedIn", match: ["linkedin.com"] },
				{ label: "X", match: ["x.com"] },
			],
		},
	],
};

let sheets: Map<string, Sheet>;

function seed() {
	sheets = new Map([
		[
			CARDS_ID,
			{
				id: CARDS_ID,
				title: "Social cards 2026-10-01",
				revision: 1,
				columns: [
					"#",
					"Type",
					"Source",
					"Who",
					"Why",
					"Draft",
					"Useful?",
					"Reason",
					"Did it?",
				],
				rows: [
					[
						"1",
						"Comment",
						"https://linkedin.com/posts/mira-okafor-1",
						"Mira Okafor",
						"R9: asked about pricing",
						"Happy to share our notes.",
						null,
						null,
						null,
					],
					[
						"2",
						"Reply",
						"https://x.com/rheaquill/status/2",
						"Rhea Quill",
						"Mentioned the launch",
						"Thanks for the mention!",
						null,
						null,
						null,
					],
					[
						"3",
						"Comment",
						"https://linkedin.com/posts/ada-lind-3",
						"Ada Lind",
						"New role",
						"Congratulations!",
						null,
						null,
						null,
					],
				],
			},
		],
		[
			RULES_ID,
			{
				id: RULES_ID,
				title: "Rules",
				revision: 1,
				columns: ["Rule id", "Rule", "Status"],
				rows: [
					["R9", "Flag pricing questions", "active"],
					["R10", "Skip reposts", "proposed"],
				],
			},
		],
	]);
}

function outputRow(sheet: Sheet) {
	return {
		id: sheet.id,
		organizationId: "org_fictional",
		workspaceId: WORKSPACE_ID,
		kind: "sheet",
		title: sheet.title,
		status: "active",
		currentRevisionId: "66666666-6666-4666-8666-666666666666",
		createdByKind: "user",
		createdById: "user_fictional",
		createdAt: "2026-10-01T08:00:00.000Z",
		updatedAt: "2026-10-01T08:00:00.000Z",
	};
}

function detail(sheet: Sheet) {
	return {
		output: outputRow(sheet),
		currentRevision: {
			revision: sheet.revision,
			content: { kind: "sheet", columns: sheet.columns, rows: sheet.rows },
		},
	};
}

let tools: WebMcpSpecTool[] = [];
let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
	seed();
	api.outputs.history.mockResolvedValue({
		revisions: [],
		pending: [],
		nextBeforeRevision: null,
	});
	// Invocation telemetry posts to the network; it has its own suite.
	setWebMcpInvocationObserver(null);
	tools = [];
	setModelContextResolverForTests(() => ({
		registerTool: (tool, options) => {
			tools = [...tools, tool];
			options?.signal?.addEventListener("abort", () => {
				tools = tools.filter((t) => t !== tool);
			});
		},
	}));
	api.outputs.list.mockImplementation(async () => ({
		items: [...sheets.values()].map(outputRow),
		truncated: false,
	}));
	api.outputs.get.mockImplementation(async ({ outputId }) =>
		detail(sheets.get(outputId)!),
	);
	api.outputs.setSheetRange.mockImplementation(
		async ({ outputId, startRow, startColumn, cells, expectedRevision }) => {
			const sheet = sheets.get(outputId)!;
			if (expectedRevision !== sheet.revision)
				throw Object.assign(new Error("conflict"), { code: "CONFLICT" });
			(cells as Cell[][]).forEach((row, r) =>
				row.forEach((value, c) => {
					sheet.rows[startRow + r]![startColumn + c] = value;
				}),
			);
			sheet.revision += 1;
			const next = detail(sheet);
			return { output: next.output, revision: next.currentRevision };
		},
	);
});

afterEach(() => {
	act(() => root?.unmount());
	host?.remove();
	root = null;
	host = null;
	setModelContextResolverForTests(null);
	vi.clearAllMocks();
});

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

async function mount(appConfig: CardReviewConfig = config) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	act(() =>
		root?.render(
			createElement(
				QueryClientProvider,
				{ client },
				createElement(CardReviewApp, { config: appConfig }),
			),
		),
	);
	await flush();
}

async function call(
	name: string,
	args: Record<string, unknown> = {},
): Promise<{
	data: Record<string, unknown>;
	isError?: true;
	message?: string;
}> {
	const tool = tools.find((t) => t.name === name);
	if (!tool) throw new Error(`tool not registered: ${name}`);
	let result:
		| { data: Record<string, unknown>; isError?: true; message?: string }
		| undefined;
	await act(async () => {
		// The spec surface resolves to structured data and rejects on errors.
		try {
			const value = await tool.execute(args);
			result = { data: (value ?? {}) as Record<string, unknown> };
		} catch (error) {
			result = {
				data: {},
				isError: true,
				message: error instanceof Error ? error.message : String(error),
			};
		}
	});
	await flush();
	return result!;
}

const shownWho = () =>
	host?.querySelector("[data-card-review-card] p")?.textContent ?? null;
const nextCard = async () =>
	(await call("card_review_next_card")).data.card as {
		cardKey: string;
		who: string;
	};

describe("Card review WebMCP tools", () => {
	it("registers while the app is open and unregisters when it closes", async () => {
		await mount();
		expect(tools.map((t) => t.name)).toEqual([
			"card_review_next_card",
			"card_review_set_verdict",
			"card_review_do_it",
			"revise_review_card_draft",
			"card_review_snooze",
			"card_review_skip",
			"card_review_undo",
			"card_review_filter",
			"card_review_pending_rules",
			"card_review_decide_rule",
		]);
		const readOnly = tools
			.filter((t) => t.annotations.readOnlyHint)
			.map((t) => t.name);
		expect(readOnly).toEqual([
			"card_review_next_card",
			"card_review_pending_rules",
		]);
		const filter = tools.find((t) => t.name === "card_review_filter")!;
		expect(
			(filter.inputSchema.properties as { channel: { enum: string[] } }).channel
				.enum,
		).toEqual(["all", "linkedin", "x"]);

		act(() => root?.unmount());
		root = null;
		expect(tools).toEqual([]);
	});

	it("refuses a stale card key, an unknown chip and a bad verdict", async () => {
		await mount();
		const card = await nextCard();
		for (const args of [
			{ cardKey: `${CARDS_ID}:2`, verdict: "useful" },
			{ cardKey: card.cardKey, verdict: "useful", chips: ["Made up"] },
			{ cardKey: card.cardKey, verdict: "maybe" },
		]) {
			expect((await call("card_review_set_verdict", args)).isError).toBe(true);
		}
		expect(api.outputs.setSheetRange).not.toHaveBeenCalled();
	});

	it.each(["card_review_snooze", "card_review_skip"])(
		"%s leaves the queue unchanged without a string card key",
		async (name) => {
			await mount();
			const before = (await call("card_review_next_card")).data;
			expect(before.card).not.toBeNull();
			expect(
				tools.find((tool) => tool.name === name)?.inputSchema.required,
			).toContain("cardKey");

			for (const args of [{}, { cardKey: 1 }]) {
				expect(await call(name, args)).toMatchObject({
					isError: true,
					message: "Call card_review_next_card and use its cardKey.",
				});
				expect((await call("card_review_next_card")).data).toEqual(before);
			}
		},
	);

	it("uses a plain reason in both the toast and the tool error when a verdict save fails", async () => {
		await mount();
		const card = await nextCard();
		api.outputs.setSheetRange.mockRejectedValueOnce(
			new TypeError("Failed to fetch"),
		);

		const result = await call("card_review_set_verdict", {
			cardKey: card.cardKey,
			verdict: "useful",
		});

		expect(result).toMatchObject({
			isError: true,
			message: "The verdict was not saved: Try again in a moment.",
		});
		expect(toast.error).toHaveBeenCalledWith("The verdict was not saved", {
			description: "Try again in a moment.",
		});
	});
});

describe("Do it that runs the source's skill", () => {
	const MAILBOX = "77777777-7777-4777-8777-777777777777";
	const inbox: CardReviewConfig = {
		version: 1,
		sources: [
			{
				label: "Inbox",
				workspaceId: WORKSPACE_ID,
				cardSheetPrefix: "Social cards ",
				maxRuns: 3,
				columns: {
					number: "#",
					type: "Type",
					source: "Source",
					who: "Who",
					why: "Why",
					action: "Action",
					draft: "Draft",
					useful: "Useful?",
					reason: "Reason",
					done: "Did it?",
					result: "Result",
				},
				doIt: "run_skill",
				run: {
					skillId: "inbox-actions",
					actions: [
						{ kind: "archive", match: ["archive"] },
						{ kind: "reply_draft", match: ["draft a reply"] },
					],
				},
			},
		],
	};

	beforeEach(() => {
		const sheet = sheets.get(CARDS_ID)!;
		sheet.columns.push("Action");
		const actions = [
			"Archive the thread",
			"Draft a reply to Rhea",
			"Book a call with Ada",
		];
		sheet.rows.forEach((row, index) => row.push(actions[index]!));
	});

	it("asks for organise access first, and the owner's click grants it", async () => {
		api.schedules.runNow.mockResolvedValue({
			status: "needs_access",
			level: "read",
			providerName: "Gmail",
			resourceId: MAILBOX,
		});
		api.schedules.setPersonalAccess.mockResolvedValue({
			level: "organise",
			skills: [],
		});
		await mount(inbox);
		const pressed = await call("card_review_do_it", {
			cardKey: (await nextCard()).cardKey,
		});
		expect(pressed.isError).toBe(true);
		expect(JSON.stringify(pressed)).toContain("Allow organising first");
		const box = host?.querySelector("[data-card-review-allow-organising]");
		expect(box?.textContent).toContain("Allow organising first");
		const allow = [...(box?.querySelectorAll("button") ?? [])].find((b) =>
			b.textContent?.includes("Let this organise my Gmail"),
		);
		expect(allow?.textContent).toContain("never sends or deletes");
		// The agent's press never grants anything by itself.
		expect(api.schedules.setPersonalAccess).not.toHaveBeenCalled();
		const proxyError = new Error("<html>Bad gateway</html>");
		proxyError.name = "MalformedResponseError";
		api.schedules.setPersonalAccess.mockRejectedValueOnce(proxyError);
		await act(async () => allow!.click());
		expect(box?.textContent).toContain("Try again in a moment.");
		expect(box?.textContent).not.toContain(proxyError.message);

		await act(async () => allow!.click());
		await flush();
		expect(api.schedules.setPersonalAccess).toHaveBeenCalledWith({
			workspaceId: WORKSPACE_ID,
			resourceId: MAILBOX,
			level: "organise",
		});
		expect(shownWho()).toBe("Mira Okafor");
	});
});
