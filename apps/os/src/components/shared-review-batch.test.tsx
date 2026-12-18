import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
const api = vi.hoisted(() => ({
	get: vi.fn(),
	saveFeedback: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { osShares: { reviews: api } } }));
import { SharedReviewBatch } from "./shared-review-batch";
const card = {
	id: "card",
	title: "Price question",
	url: "https://example.test/thread",
	relevance: "Needs checking. Price context helps",
	draft: "Original draft",
	effort: "low",
	checks: ["Confirm current price"],
	evidence: [{ label: "Price history", url: "https://example.test/prices" }],
};
const batch = {
	id: "batch",
	shareId: "share",
	title: "Review these cards",
	sourceOutputId: "source",
	sourceRevisionId: "revision",
	createdById: "owner",
	createdAt: "2026-10-06T12:00:00Z",
	cards: [
		card,
		{
			...card,
			id: "second",
			title: "Hostile thread",
			relevance: "Skip. Low effort, but the discussion is hostile.",
			draft: "Second draft",
			checks: [],
			evidence: [],
		},
	],
};
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.resetAllMocks();
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function render(shareId = "share") {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	cleanups.push(() => {
		root.unmount();
		container.remove();
	});
	async function show(id: string) {
		await act(async () => {
			root.render(
				<SharedReviewBatch
					shareId={id}
					sessionToken="session"
					fallback={<p>Generic gadget</p>}
				/>,
			);
			await tick();
		});
	}
	await show(shareId);
	const button = (text: string, scope = "") =>
		Array.from(
			container.querySelectorAll<HTMLButtonElement>(`${scope} button`.trim()),
		).find((b) => b.textContent?.trim() === text);
	const queueItem = (title: string) =>
		container.querySelector<HTMLButtonElement>(
			`nav [data-card-id="${batch.cards.find((c) => c.title === title)!.id}"]`,
		)!;
	const click = async (element: HTMLElement | undefined) => {
		await act(async () => {
			element!.click();
			await tick();
		});
	};
	return { container, show, button, queueItem, click };
}
describe("focused review app", () => {
	it("keeps edits per card and saves the queued changes with the new revision", async () => {
		api.get.mockResolvedValue({ batch, feedback: [] });
		const firstSave = Promise.withResolvers<{
			feedback: { revision: number };
		}>();
		api.saveFeedback
			.mockReturnValueOnce(firstSave.promise)
			.mockResolvedValueOnce({ feedback: { revision: 2 } });
		const { container, button, queueItem, click } = await render();
		await click(button("Use with changes"));
		expect(queueItem("Price question").textContent).toContain(
			"Unsaved changes",
		);
		await click(queueItem("Hostile thread"));
		await click(queueItem("Price question"));
		expect(button("Use with changes")?.getAttribute("aria-pressed")).toBe(
			"true",
		);
		await click(button("Save feedback"));
		expect(api.saveFeedback).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ decision: "edit", expectedRevision: 0 }),
		);
		await click(button("Skip", "article"));
		await click(button("Save feedback"));
		expect(button("Saving…")?.disabled).toBe(true);

		// Editing again without clicking Save must leave that edit local.
		await click(button("Looks good", "article"));
		expect(api.saveFeedback).toHaveBeenCalledTimes(1);
		await act(async () => {
			firstSave.resolve({ feedback: { revision: 1 } });
			await tick();
		});
		expect(api.saveFeedback).toHaveBeenCalledTimes(2);
		expect(api.saveFeedback).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ decision: "skip", expectedRevision: 1 }),
		);
		expect(button("Looks good", "article")?.getAttribute("aria-pressed")).toBe(
			"true",
		);
		expect(container.querySelector("footer [role='status']")?.textContent).toBe(
			"Unsaved changes",
		);
	});

	it("keeps the first visible suggestion in the tab order when filtering hides the selected card", async () => {
		api.get.mockResolvedValue({ batch, feedback: [] });
		const { button, queueItem, click } = await render();
		expect(queueItem("Price question").tabIndex).toBe(0);
		expect(queueItem("Hostile thread").tabIndex).toBe(-1);

		await click(button("Skip", "nav"));
		expect(queueItem("Price question")).toBeNull();
		expect(queueItem("Hostile thread").tabIndex).toBe(0);
		expect(queueItem("Hostile thread").hasAttribute("aria-current")).toBe(
			false,
		);

		await click(button("Any", "nav"));
		expect(queueItem("Price question").tabIndex).toBe(0);
		expect(queueItem("Hostile thread").tabIndex).toBe(-1);
	});

	it("keeps the reviewer's text on a conflict and saves against the latest revision", async () => {
		api.get
			.mockResolvedValueOnce({ batch, feedback: [] })
			.mockResolvedValueOnce({
				batch,
				feedback: [
					{
						cardId: "card",
						reviewerId: "me",
						decision: "skip",
						editedReply: "Other tab",
						reason: "Other tab",
						revision: 3,
						updatedAt: "2026-10-06T13:00:00Z",
					},
				],
			});
		const firstSave = Promise.withResolvers<never>();
		api.saveFeedback
			.mockReturnValueOnce(firstSave.promise)
			.mockResolvedValueOnce({ feedback: { revision: 4 } });
		const { container, button, click } = await render();
		const reply = container.querySelector("textarea") as HTMLTextAreaElement;
		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!;
			setter.call(reply, "My edited reply");
			reply.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await click(button("Save feedback"));
		await click(button("Looks good", "article"));
		await click(button("Save feedback"));
		await act(async () => {
			firstSave.reject(
				Object.assign(new Error("changed"), { code: "CONFLICT" }),
			);
			await tick();
		});
		expect(api.saveFeedback).toHaveBeenCalledTimes(1);
		await click(button("Load latest version"));
		expect(
			(container.querySelector("textarea") as HTMLTextAreaElement).value,
		).toBe("My edited reply");
		await click(button("Save feedback"));
		expect(api.saveFeedback).toHaveBeenLastCalledWith(
			expect.objectContaining({
				expectedRevision: 3,
				editedReply: "My edited reply",
				decision: "ready",
			}),
		);
	});

	it("does not fall back to arbitrary widget tools on access failure", async () => {
		api.get.mockRejectedValue(new Error("Forbidden"));
		const { container } = await render();
		expect(container.textContent).not.toContain("Generic gadget");
	});

	it("shows a skeleton while loading and retries a failed batch in place", async () => {
		const firstLoad = Promise.withResolvers<never>();
		const retry = Promise.withResolvers<{
			batch: typeof batch;
			feedback: [];
		}>();
		api.get
			.mockReturnValueOnce(firstLoad.promise)
			.mockReturnValueOnce(retry.promise);
		const { container, button, click } = await render();
		const skeleton = '[aria-label="Opening review"] [data-slot="skeleton"]';
		expect(container.querySelector(skeleton)).not.toBeNull();

		await act(async () => firstLoad.reject(new Error("Network unavailable")));
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"Review unavailable",
		);
		await click(button("Retry"));
		expect(api.get).toHaveBeenCalledTimes(2);
		expect(api.get).toHaveBeenLastCalledWith({
			shareId: "share",
			sessionToken: "session",
		});
		expect(container.querySelector(skeleton)).not.toBeNull();

		await act(async () => retry.resolve({ batch, feedback: [] }));
		expect(container.querySelector("h2")?.textContent).toBe(batch.title);
		expect(container.querySelector(skeleton)).toBeNull();
	});

	it("loads a new batch with the same card id without carrying over the old decision", async () => {
		api.get
			.mockResolvedValueOnce({
				batch,
				feedback: [
					{
						cardId: "card",
						decision: "skip",
						editedReply: "Earlier edited draft",
						reason: "Earlier feedback",
						revision: 2,
					},
				],
			})
			.mockResolvedValueOnce({
				batch: {
					...batch,
					id: "new-batch",
					cards: [{ ...card, draft: "Fresh draft" }],
				},
				feedback: [],
			});
		const { container, show, button } = await render();
		expect(
			(container.querySelector("textarea") as HTMLTextAreaElement).value,
		).toBe("Earlier edited draft");
		await show("new-share");
		expect(
			(container.querySelector("textarea") as HTMLTextAreaElement).value,
		).toBe("Fresh draft");
		expect(button("Not sure yet")?.getAttribute("aria-pressed")).toBe("true");
	});
});
