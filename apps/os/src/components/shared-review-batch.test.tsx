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
	it("keeps unsaved edits per card when switching and blocks edits during a save", async () => {
		api.get.mockResolvedValue({ batch, feedback: [] });
		let resolveSave: (value: unknown) => void = () => {};
		api.saveFeedback.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveSave = resolve;
				}),
		);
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
		await act(async () => {
			button("Save feedback")!.click();
		});
		expect(
			(container.querySelector("textarea") as HTMLTextAreaElement).disabled,
		).toBe(true);
		expect(button("Skip", "article")?.closest("fieldset")?.disabled).toBe(true);
		await click(button("Skip", "article"));
		expect(button("Use with changes")?.getAttribute("aria-pressed")).toBe(
			"true",
		);
		await act(async () => {
			resolveSave({ feedback: { revision: 1 } });
			await tick();
		});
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
		api.saveFeedback
			.mockRejectedValueOnce(
				Object.assign(new Error("changed"), { code: "CONFLICT" }),
			)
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
		await click(button("Load latest version"));
		expect(
			(container.querySelector("textarea") as HTMLTextAreaElement).value,
		).toBe("My edited reply");
		await click(button("Save feedback"));
		expect(api.saveFeedback).toHaveBeenLastCalledWith(
			expect.objectContaining({
				expectedRevision: 3,
				editedReply: "My edited reply",
			}),
		);
	});

	it("does not fall back to arbitrary widget tools on access failure", async () => {
		api.get.mockRejectedValue(new Error("Forbidden"));
		const { container } = await render();
		expect(container.textContent).not.toContain("Generic gadget");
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
