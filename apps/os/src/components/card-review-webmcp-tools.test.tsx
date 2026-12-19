import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CardReviewConfig } from "@tedix/api-contract/schemas/os-card-review";
import type { WebMcpSpecTool } from "@tedix/webmcp-core/model-context";
import {
	setModelContextResolverForTests,
	setWebMcpInvocationObserver,
} from "@tedix/webmcp-core/registry";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { toast } from "@/components/kumo/toast";
import { CardReviewApp } from "./card-review-app";

const api = vi.hoisted(() => ({
	outputs: {
		list: vi.fn(),
		get: vi.fn(),
		setSheetRange: vi.fn(),
		history: vi.fn().mockResolvedValue({
			revisions: [],
			pending: [],
			nextBeforeRevision: null,
		}),
	},
	schedules: {
		list: vi.fn().mockResolvedValue({ items: [] }),
		runNow: vi.fn(),
		setPersonalAccess: vi.fn(),
	},
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: api,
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
			recordInteraction: vi.fn().mockResolvedValue({}),
		},
	},
}));

vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = "33333333-3333-4333-8333-333333333333";
const CARDS_ID = "44444444-4444-4444-8444-444444444444";
const MAILBOX = "77777777-7777-4777-8777-777777777777";

const output = {
	id: CARDS_ID,
	kind: "sheet",
	status: "active",
	title: "Review cards 2026-10-01",
	createdAt: "2026-10-01T08:00:00.000Z",
};

const source = {
	label: "Inbox",
	workspaceId: WORKSPACE_ID,
	cardSheetPrefix: "Review cards ",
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
	},
};

const tools = new Map<string, WebMcpSpecTool>();
let root: Root | null;
let host: HTMLElement;

beforeEach(() => {
	setWebMcpInvocationObserver(null);
	setModelContextResolverForTests(() => ({
		registerTool: (tool, options) => {
			tools.set(tool.name, tool);
			options?.signal?.addEventListener("abort", () => {
				if (tools.get(tool.name) === tool) tools.delete(tool.name);
			});
		},
	}));
	api.outputs.list.mockResolvedValue({ items: [output], truncated: false });
	api.outputs.get.mockResolvedValue({
		output,
		currentRevision: {
			revision: 1,
			content: {
				kind: "sheet",
				columns: Object.values(source.columns),
				rows: [
					[
						"1",
						"Email",
						"Thread one",
						"Mira Okafor",
						"Resolved",
						"Archive the thread",
						"",
						null,
						null,
						null,
					],
					[
						"2",
						"Email",
						"Thread two",
						"Rhea Quill",
						"Needs a reply",
						"Draft a reply",
						"Thanks for reaching out.",
						null,
						null,
						null,
					],
				],
			},
		},
	});
	api.outputs.setSheetRange.mockRejectedValue(
		new Error("Unexpected sheet write"),
	);
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
});

afterEach(() => {
	act(() => root?.unmount());
	host.remove();
	setModelContextResolverForTests(null);
	tools.clear();
	vi.clearAllMocks();
});

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

async function mount(
	overrides: Partial<CardReviewConfig["sources"][number]> = {},
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	act(() =>
		root?.render(
			<QueryClientProvider client={client}>
				<CardReviewApp
					config={{
						version: 1,
						sources: [{ ...source, doIt: "approve", ...overrides }],
					}}
				/>
			</QueryClientProvider>,
		),
	);
	await flush();
}

async function call(name: string, args: Record<string, unknown> = {}) {
	const tool = tools.get(name);
	if (!tool) throw new Error(`Tool not registered: ${name}`);
	let data: unknown;
	let error: string | undefined;
	await act(async () => {
		try {
			data = await tool.execute(args);
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		}
	});
	await flush();
	return { data, error };
}

async function openCardKey() {
	const { data } = await call("card_review_next_card");
	return (data as { card: { cardKey: string } }).card.cardKey;
}

it("offers read and write tools only while Card review is open", async () => {
	await mount();
	expect(tools.get("card_review_next_card")?.annotations).toMatchObject({
		readOnlyHint: true,
		untrustedContentHint: true,
	});
	expect(tools.get("card_review_set_verdict")?.annotations).toMatchObject({
		readOnlyHint: false,
	});
	act(() => root?.unmount());
	root = null;
	expect(tools.size).toBe(0);
});

it("keeps the queue unchanged without a card key and refuses invalid verdict writes", async () => {
	await mount();
	const firstKey = await openCardKey();
	for (const name of ["card_review_snooze", "card_review_skip"]) {
		expect(tools.get(name)?.inputSchema.required).toContain("cardKey");
		for (const args of [{}, { cardKey: 1 }]) {
			expect((await call(name, args)).error).toContain("cardKey");
			expect(await openCardKey()).toBe(firstKey);
		}
	}

	expect(
		(await call("card_review_skip", { cardKey: firstKey })).error,
	).toBeUndefined();
	const currentKey = await openCardKey();
	expect(currentKey).not.toBe(firstKey);
	for (const args of [
		{ cardKey: firstKey, verdict: "useful" },
		{ cardKey: currentKey, verdict: "useful", chips: ["Made up"] },
		{ cardKey: currentKey, verdict: "maybe" },
	]) {
		expect((await call("card_review_set_verdict", args)).error).toBeDefined();
	}
	expect(api.outputs.setSheetRange).not.toHaveBeenCalled();
});

it("returns a plain reason to the agent when a verdict save fails", async () => {
	await mount();
	api.outputs.setSheetRange.mockRejectedValueOnce(
		new TypeError("Failed to fetch"),
	);
	const { error } = await call("card_review_set_verdict", {
		cardKey: await openCardKey(),
		verdict: "useful",
	});
	expect(error).toBe("The verdict was not saved: Try again in a moment.");
	expect(toast.error).toHaveBeenCalledWith("The verdict was not saved", {
		description: "Try again in a moment.",
	});
});

it("requires the person's click for organising access and allows a retry", async () => {
	api.schedules.runNow.mockResolvedValue({
		status: "needs_access",
		level: "read",
		providerName: "Gmail",
		resourceId: MAILBOX,
	});
	const proxyError = new Error("<html>Bad gateway</html>");
	proxyError.name = "MalformedResponseError";
	api.schedules.setPersonalAccess
		.mockRejectedValueOnce(proxyError)
		.mockResolvedValueOnce({ level: "organise", skills: [] });
	await mount({
		doIt: "run_skill",
		run: {
			skillId: "inbox-actions",
			actions: [{ kind: "archive", match: ["archive"] }],
		},
	});

	const cardKey = await openCardKey();
	expect((await call("card_review_do_it", { cardKey })).error).toContain(
		"Allow organising first",
	);
	expect(api.schedules.setPersonalAccess).not.toHaveBeenCalled();

	const panel = host.querySelector("[data-card-review-allow-organising]");
	const allow = [...(panel?.querySelectorAll("button") ?? [])].find((button) =>
		button.textContent?.includes("Let this organise my Gmail"),
	);
	expect(allow?.textContent).toContain("never sends or deletes");
	await act(async () => allow!.click());
	expect(panel?.textContent).toContain("Try again in a moment.");
	expect(panel?.textContent).not.toContain(proxyError.message);

	await act(async () => allow!.click());
	expect(api.schedules.setPersonalAccess).toHaveBeenLastCalledWith({
		workspaceId: WORKSPACE_ID,
		resourceId: MAILBOX,
		level: "organise",
	});
	expect(await openCardKey()).toBe(cardKey);
});
