import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ReviewFeedbackSummary } from "./review-feedback-summary";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ listFeedback: vi.fn() }));

vi.mock("@/lib/api", () => ({
	osApi: { osShares: { reviews: { listFeedback: mocks.listFeedback } } },
}));

const shareId = "00000000-0000-4000-8000-000000000001";

async function renderSummary() {
	const host = document.createElement("div");
	const root = createRoot(host);
	const settle = () => act(() => new Promise((resolve) => setTimeout(resolve)));
	await act(async () => {
		root.render(<ReviewFeedbackSummary shareId={shareId} />);
	});
	await settle();
	return { host, root, settle };
}

it("shows Retry when answers fail to load and recovers on retry", async () => {
	mocks.listFeedback.mockReset();
	mocks.listFeedback
		.mockRejectedValueOnce(new Error("network down"))
		.mockResolvedValueOnce({
			batch: { id: "batch-1", cards: [] },
			feedback: [],
			rounds: [],
		});
	const { host, root, settle } = await renderSummary();
	try {
		expect(host.textContent).toContain("Answers so far couldn't be loaded");
		const retry = Array.from(host.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Try again"),
		);
		expect(retry).toBeDefined();
		await act(async () => retry?.click());
		await settle();
		expect(mocks.listFeedback).toHaveBeenCalledTimes(2);
		expect(host.textContent).toContain("No answers yet.");
	} finally {
		act(() => root.unmount());
	}
});

it("renders nothing when the link has no round yet", async () => {
	mocks.listFeedback.mockReset();
	mocks.listFeedback.mockRejectedValueOnce(
		Object.assign(new Error("Review share unavailable"), { code: "NOT_FOUND" }),
	);
	const { host, root } = await renderSummary();
	try {
		expect(host.textContent).toBe("");
	} finally {
		act(() => root.unmount());
	}
});

it("never shows another link's answers while switching links", async () => {
	const feedbackFor = (title: string) => ({
		batch: { id: title, cards: [{ id: "card", title }] },
		feedback: [
			{
				cardId: "card",
				reviewerId: "reviewer",
				decision: "ready",
				updatedAt: "2026-12-01T00:00:00Z",
			},
		],
		rounds: [],
	});
	const slow = Promise.withResolvers<ReturnType<typeof feedbackFor>>();
	mocks.listFeedback.mockReset();
	mocks.listFeedback
		.mockReturnValueOnce(slow.promise)
		.mockResolvedValueOnce(feedbackFor("Current link"))
		.mockReturnValueOnce(new Promise(() => {}));

	const { host, root } = await renderSummary();
	try {
		await act(async () => {
			root.render(<ReviewFeedbackSummary shareId="current-link" />);
		});
		expect(host.textContent).toContain("Current link");

		await act(async () => slow.resolve(feedbackFor("Previous link")));
		expect(host.textContent).toContain("Current link");
		expect(host.textContent).not.toContain("Previous link");

		await act(async () => {
			root.render(<ReviewFeedbackSummary shareId="pending-link" />);
		});
		expect(host.textContent).toBe("");
	} finally {
		act(() => root.unmount());
	}
});
