import { plainDecisionText } from "@/lib/plain-decision-text";
import {
	CardFaceContext,
	DeckDraftContext,
	type DeckCardDraft,
} from "./deck-presentation-context";
import { act, type ContextType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { DecisionCardFeedback } from "./decision-card-types";
import { WorkDecisionCard } from "./work-decision-card";

vi.mock("@/components/kumo/toast", () => ({ toast: { success: vi.fn() } }));
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(() => {
	act(() => root?.unmount());
	host?.remove();
});
async function mount(
	props: Partial<Parameters<typeof WorkDecisionCard>[0]> = {},
) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const decide = vi.fn(async (_feedback: DecisionCardFeedback) => {});
	await act(async () =>
		root.render(
			<WorkDecisionCard
				kind="outbound"
				title="Reply to Morgan"
				askedBy="Robin"
				body="Thanks, Morgan."
				actions={[
					{ id: "send", label: "Send", intent: "approve" },
					{ id: "manual", label: "Approve, I'll send" },
					{ id: "reject", label: "Not this", intent: "reject" },
				]}
				onDecision={decide}
				{...props}
			/>,
		),
	);
	return decide;
}
async function click(label: string) {
	const button = [...document.querySelectorAll("button")].find(
		(item) => item.textContent === label,
	);
	if (!button) throw new Error(`Missing button: ${label}`);
	await act(async () => button.click());
}
async function typeAnswer(value: string) {
	const input = host.querySelector("textarea")!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

describe("fast decision cards", () => {
	it("requires explicit confirmation for standing rules, including keyboard", async () => {
		const decide = await mount({
			kind: "approval",
			actions: [
				{
					id: "always",
					label: "Always allow this",
					intent: "approve",
					confirm: "Allow this action across the organization?",
				},
			],
		});
		await act(async () =>
			host
				.querySelector("section")!
				.dispatchEvent(
					new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
				),
		);
		expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
		expect(decide).not.toHaveBeenCalled();
		await click("Confirm");
		expect(decide).toHaveBeenCalledTimes(1);
	});

	it("fences repeated keyboard gestures while an action is in flight", async () => {
		const onDecision = vi.fn(() => new Promise(() => {}));
		await mount({ onDecision });
		await act(async () => {
			for (let i = 0; i < 3; i++)
				host
					.querySelector("section")!
					.dispatchEvent(
						new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
					);
		});
		expect(onDecision).toHaveBeenCalledTimes(1);
	});
});

const FACE = {
	version: 2 as const,
	title: "Review the workshop plan?",
	context: "Morgan needs the room choice today.",
	body: "Saves the proposed room for review.",
	recommendation: "Review first because the group size changed.",
};
async function mountFace(
	state: NonNullable<ContextType<typeof CardFaceContext>>,
	props: Pick<Parameters<typeof WorkDecisionCard>[0], "kind" | "actions"> &
		Partial<Parameters<typeof WorkDecisionCard>[0]>,
	decide = vi.fn(async (_feedback: DecisionCardFeedback) => {}),
) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<CardFaceContext.Provider value={state}>
				<WorkDecisionCard
					askedBy="Robin"
					title="Original request"
					onDecision={decide}
					{...props}
				/>
			</CardFaceContext.Provider>,
		),
	);
	return decide;
}

it.each([
	["the recommended answer", "yes"],
	["another answer on the card", "later"],
])(
	"never auto-decides a card when %s acts on a task",
	async (_name, actingId) => {
		vi.useFakeTimers();
		try {
			const decide = await mountFace(
				{
					presentation: { ...FACE, recommendedIntent: "approve" as const },
					confidence: 0.99,
					preferences: { decideForMe: { decision: "auto" as const } },
				},
				{
					kind: "decision",
					actions: [
						{
							id: "yes",
							label: "Yes",
							intent: "approve",
							acts: actingId === "yes",
						},
						{
							id: "later",
							label: "Later",
							intent: "later",
							acts: actingId === "later",
						},
					],
				},
			);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(10000);
			});
			expect(decide).not.toHaveBeenCalled();
			await click("Answer yes");
			expect(decide).toHaveBeenCalledWith(
				expect.objectContaining({ action: "yes" }),
			);
		} finally {
			vi.useRealTimers();
		}
	},
);

it("refuses a secret-like answer before invoking any card mutation", async () => {
	const decide = await mount({
		kind: "question",
		title: "What should change?",
		body: "Tell the agent your preference",
		actions: [{ id: "answer", label: "Answer", intent: "approve" }],
	});
	await typeAnswer("fc-" + "fictional".repeat(5));
	await click("Answer");
	expect(host.querySelector('[role="alert"]')).not.toBeNull();
	expect(decide).not.toHaveBeenCalled();
});

it("binds the next plain Answer to the newer note it showed", async () => {
	const stale = (through: string) =>
		Object.assign(new Error("The linked Work has a newer comment: raw"), {
			code: "CONFLICT",
			data: { reason: "newer_comment", reviewedChangesThrough: through },
		});
	const decide = vi
		.fn(async (_feedback: DecisionCardFeedback) => {})
		.mockRejectedValueOnce(stale("2026-11-04T09:20:00.000Z"))
		.mockRejectedValueOnce(stale("2026-11-04T09:30:00.000Z"));
	await mountFace(
		{
			presentation: { ...FACE, title: "Keep dark-factory private?" },
			confidence: null,
		},
		{
			kind: "question",
			actions: [
				{ id: "answer", label: "Answer", intent: "approve" },
				{ id: "no", label: "No / Not needed", intent: "reject" },
			],
		},
		decide,
	);
	await click("Keep dark-factory private");
	expect(host.querySelector('[role="alert"]')).not.toBeNull();
	await click("Keep dark-factory private");
	expect(decide).toHaveBeenLastCalledWith(
		expect.objectContaining({
			reviewedChangesThrough: "2026-11-04T09:20:00.000Z",
		}),
	);
	// A note newer than the one read still blocks, and is shown in turn.
	expect(host.querySelector('[role="alert"]')).not.toBeNull();
	await click("Keep dark-factory private");
	expect(decide).toHaveBeenCalledTimes(3);
	expect(decide).toHaveBeenLastCalledWith(
		expect.objectContaining({
			reviewedChangesThrough: "2026-11-04T09:30:00.000Z",
		}),
	);
	expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("keeps a refused answer after the person leaves, and saves it with one click", async () => {
	const decide = vi
		.fn(async (_feedback: DecisionCardFeedback) => {})
		.mockRejectedValueOnce(
			Object.assign(new Error("Refused"), {
				code: "CONFLICT",
				data: {
					reason: "newer_comment",
					reviewedChangesThrough: "2026-11-04T09:20:00.000Z",
					note: "The room now seats twelve.",
				},
			}),
		);
	const open = (version: number) =>
		mount({
			kind: "question",
			title: "Which room?",
			body: "",
			actions: [{ id: "answer", label: "Answer", intent: "approve" }],
			answerTarget: { id: "fictional-room", version, title: "Which room?" },
			onDecision: decide,
		});
	const leave = () => {
		act(() => root.unmount());
		host.remove();
	};
	const notice = () => host.querySelector('[role="alert"]')?.textContent ?? "";
	await open(1);
	await typeAnswer("The large room");
	await click("Answer");
	leave();

	// The question was edited: the old answer is not offered for it.
	await open(2);
	expect(notice()).toContain("Your answer was not saved");
	expect(notice()).not.toContain("Save my answer");
	leave();

	await open(1);
	expect(notice()).toContain("The room now seats twelve.");
	expect(host.querySelector("textarea")!.value).toBe("The large room");
	expect(decide).toHaveBeenCalledTimes(1);
	await click("Save my answer");
	expect(decide).toHaveBeenCalledTimes(2);
	expect(decide).toHaveBeenLastCalledWith(
		expect.objectContaining({
			body: "The large room",
			reviewedChangesThrough: "2026-11-04T09:20:00.000Z",
		}),
	);
	leave();
	await open(1);
	expect(notice()).toBe("");
});

it("saves a refused yes from the deck on the card's own page", async () => {
	const decide = vi
		.fn(async (_feedback: DecisionCardFeedback) => {})
		.mockRejectedValueOnce(
			Object.assign(new Error("Refused"), {
				code: "CONFLICT",
				data: {
					reason: "newer_comment",
					reviewedChangesThrough: "2026-11-04T09:20:00.000Z",
				},
			}),
		);
	const props = {
		kind: "question" as const,
		title: "Keep dark-factory private?",
		actions: [
			{ id: "answer", label: "Answer", intent: "approve" as const },
			{ id: "no", label: "No / Not needed", intent: "reject" as const },
		],
		answerTarget: { id: "fictional-yes", version: 1, title: "Keep it?" },
	};
	await mountFace(
		{
			presentation: { ...FACE, title: "Keep dark-factory private?" },
			confidence: null,
		},
		props,
		decide,
	);
	await click("Keep dark-factory private");
	act(() => root.unmount());
	host.remove();
	await mount({ ...props, onDecision: decide });
	await click("Save my answer: Yes: Keep dark-factory private");
	expect(decide).toHaveBeenLastCalledWith(
		expect.objectContaining({
			body: "Yes: Keep dark-factory private",
			reviewedChangesThrough: "2026-11-04T09:20:00.000Z",
		}),
	);
});

it("preserves an unsaved answer draft across remounts and clears it after save", async () => {
	const store = new Map<string, DeckCardDraft>();
	const draftContext = (key: string) => ({
		key,
		read: (k: string) => store.get(k),
		write: (k: string, value: DeckCardDraft | null) => {
			if (value) store.set(k, value);
			else store.delete(k);
		},
		clear: (k: string) => {
			store.delete(k);
		},
	});
	const decide = vi.fn(async (_feedback: DecisionCardFeedback) => {});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const renderCard = (key: string, title: string) =>
		act(async () =>
			root.render(
				<DeckDraftContext.Provider value={draftContext(key)}>
					<WorkDecisionCard
						key={key}
						kind="question"
						askedBy="Robin"
						title={title}
						actions={[{ id: "answer", label: "Answer", intent: "approve" }]}
						onDecision={decide}
					/>
				</DeckDraftContext.Provider>,
			),
		);
	await renderCard("decide:card-1:1", "Which rollout window should we use?");
	await typeAnswer("Hold until Tuesday morning");
	// Paging to card 2 shows a clean field, and returning to card 1 restores the draft.
	await renderCard("decide:card-2:1", "Confirm staging retention?");
	expect(host.querySelector("textarea")!.value).toBe("");
	await renderCard("decide:card-1:1", "Which rollout window should we use?");
	expect(host.querySelector("textarea")!.value).toBe(
		"Hold until Tuesday morning",
	);
	expect(decide).not.toHaveBeenCalled();
	await click("Answer");
	expect(decide).toHaveBeenCalledWith(
		expect.objectContaining({ body: "Hold until Tuesday morning" }),
	);
	expect(store.has("decide:card-1:1")).toBe(false);
});

it("keeps the full question and the qualifying words at the end of its explanation", async () => {
	const title =
		"Should we move the workshop to a different room after every organizer confirms the revised seating plan, including the guests who need step-free access?";
	const explanation = "All guests are accounted for.";
	await mountFace(
		{ presentation: { ...FACE, title, body: explanation }, confidence: null },
		{ kind: "question", actions: [] },
	);
	expect(host.querySelector("h2")?.textContent).toBe(title);
	expect(host.querySelector(".fd-face")?.textContent).toContain(explanation);
	expect(plainDecisionText(explanation)).toBe(explanation);
});
