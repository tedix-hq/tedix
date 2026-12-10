import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	cardHistory: vi.fn(),
	regenerateCard: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		workInteractions: api,
		attention: {},
		workItems: {},
		learningFeedback: {},
		workAgentSessions: { attention: vi.fn() },
	},
}));
import { CardRevisionPanel } from "./card-revision-panel";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("focuses committed feedback and preserves its return target across selection updates", async () => {
	const host = document.createElement("section");
	host.tabIndex = 0;
	document.body.append(host);
	const root = createRoot(host);
	const frames = new Map<number, FrameRequestCallback>();
	let nextFrame = 0;
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.set(++nextFrame, callback);
		return nextFrame;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
	const runFrames = () => {
		const pending = [...frames.values()];
		frames.clear();
		for (const callback of pending) callback(performance.now());
	};
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<div data-card-feedback-content tabIndex={-1}>
						Hi Morgan,
					</div>
					<CardRevisionPanel target={{ requestId: "draft", version: 1 }} />
				</QueryClientProvider>,
			),
		);
		runFrames();
		host.focus();
		await act(async () => {
			host.dispatchEvent(
				new KeyboardEvent("keydown", { key: "c", bubbles: true }),
			);
			runFrames();
		});
		runFrames();
		expect(document.activeElement).toBe(
			host.querySelector('[aria-label="What should change?"]'),
		);
		const content = host.querySelector<HTMLElement>(
			"[data-card-feedback-content]",
		)!;
		content.focus();
		const range = document.createRange();
		range.selectNodeContents(content);
		window.getSelection()!.removeAllRanges();
		window.getSelection()!.addRange(range);
		window.getSelection()!.getRangeAt(0).getBoundingClientRect = () =>
			new DOMRect(0, 0, 100, 20);
		const select = async () => {
			await act(async () =>
				content.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true })),
			);
			runFrames();
		};
		await select();
		const dialog = document.querySelector<HTMLElement>(
			'[aria-label="Comment on selected text"]',
		)!;
		expect(document.activeElement).toBe(dialog);
		await select();
		await act(async () =>
			dialog.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			),
		);
		runFrames();
		expect(document.activeElement).toBe(content);
	} finally {
		act(() => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("lists a card's versions and regenerates its text, showing the new copy", async () => {
	const requestId = "10000000-0000-4000-8000-000000000001";
	const revision = (n: number, body: string) => ({
		id: `20000000-0000-4000-8000-00000000000${n}`,
		requestId,
		revision: n,
		body,
		proposal: null,
		cause: n === 1 ? "initial" : "agent_rewrite",
		instruction: null,
		anchors: null,
		keptHunks: null,
		summary: null,
	});
	api.cardHistory.mockResolvedValue({
		revisions: [revision(1, "First draft"), revision(2, "Second draft")],
		styleRules: [],
		nextBeforeRevision: null,
		pending: null,
		stalled: null,
	});
	api.regenerateCard.mockResolvedValue({
		id: requestId,
		version: 4,
		metadata: {
			cardPresentation: {
				version: 2,
				title: "Should we ship the fix today?",
				body: "The fix passed review.",
				recommendation: "Ship it because the review passed.",
			},
		},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const flush = () => act(async () => new Promise((r) => setTimeout(r, 20)));
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<CardRevisionPanel target={{ requestId, version: 3 }} />
				</QueryClientProvider>,
			),
		);
		await flush();
		expect(host.textContent).toContain("Version 2");
		expect(host.textContent).toContain("Restore version 1");
		const regenerate = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Regenerate",
		)!;
		await act(async () => regenerate.click());
		await flush();
		expect(api.regenerateCard).toHaveBeenCalledExactlyOnceWith({
			requestId,
			expectedRequestVersion: 3,
		});
		expect(host.querySelector('[role="status"]')?.textContent).toContain(
			"Should we ship the fix today?",
		);
	} finally {
		act(() => root.unmount());
		client.clear();
		host.remove();
	}
});
