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
	if (!button) {
		// Quiet controls such as "Give feedback" live in the "⋯" menu.
		const more = host.querySelector<HTMLButtonElement>(
			'button[aria-label="More actions"]',
		);
		if (more) {
			await act(async () => more.click());
			const item = [
				...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
			].find((entry) => entry.textContent === label);
			if (item) {
				await act(async () => item.click());
				return;
			}
		}
	}
	expect(button).toBeDefined();
	await act(async () => button!.click());
}
async function type(selector: string, value: string) {
	const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(
		selector,
	)!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			input instanceof HTMLTextAreaElement
				? HTMLTextAreaElement.prototype
				: HTMLInputElement.prototype,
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
const FACE_ACTIONS = [
	{ id: "yes", label: "Yes", intent: "approve" as const },
	{ id: "later", label: "Later", intent: "later" as const },
];
async function mountFace(
	state: NonNullable<ContextType<typeof CardFaceContext>>,
	decide = vi.fn(async (_feedback: DecisionCardFeedback) => {}),
	props: Partial<Parameters<typeof WorkDecisionCard>[0]> = {},
) {
	if (!host?.isConnected) {
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
	}
	await act(async () =>
		root.render(
			<CardFaceContext.Provider value={state}>
				<WorkDecisionCard
					kind="decision"
					askedBy="Robin"
					title="Confirm who staffs the booth?"
					body="Confirm who staffs the booth and send the guest list yourself for the Demo Day on 20 October. Booth setup must finish by 13:59 Berlin."
					actions={FACE_ACTIONS}
					onDecision={decide}
					{...props}
				/>
			</CardFaceContext.Provider>,
		),
	);
	return decide;
}
const actionButtons = () => [
	...host.querySelectorAll<HTMLButtonElement>("[data-decision-intent]"),
];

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
				undefined,
				{
					actions: FACE_ACTIONS.map((action) =>
						action.id === actingId ? { ...action, acts: true } : action,
					),
				},
			);
			expect(host.querySelector(".fd-auto-decide")).toBeNull();
			await act(async () => {
				vi.advanceTimersByTime(10000);
			});
			await act(async () => {});
			expect(decide).not.toHaveBeenCalled();
			// The person can still pick it.
			expect(actionButtons().some((button) => !button.disabled)).toBe(true);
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
	await type(
		'textarea[aria-label="Your answer"]',
		"fc-" + "fictional".repeat(5),
	);
	await click("Answer");
	expect(host.querySelector('[role="alert"]')?.textContent).toContain(
		"use connection settings",
	);
	expect(decide).not.toHaveBeenCalled();
});

async function mountQuestion(
	title: string,
	decide = vi.fn(async (_feedback: DecisionCardFeedback) => {}),
) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<CardFaceContext.Provider
				value={{
					presentation: { ...FACE, title },
					confidence: null,
				}}
			>
				<WorkDecisionCard
					kind="question"
					askedBy="Robin"
					title="Original request"
					actions={[
						{ id: "answer", label: "Answer", intent: "approve" },
						{ id: "no", label: "No / Not needed", intent: "reject" },
					]}
					onDecision={decide}
				/>
			</CardFaceContext.Provider>,
		),
	);
	return decide;
}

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
	await mountQuestion("Keep dark-factory private?", decide);
	await click("Keep private");
	expect(host.querySelector(".fd-stale")).not.toBeNull();
	await click("Keep private");
	expect(decide).toHaveBeenLastCalledWith(
		expect.objectContaining({
			reviewedChangesThrough: "2026-11-04T09:20:00.000Z",
		}),
	);
	// A note newer than the one read still blocks, and is shown in turn.
	expect(host.querySelector(".fd-stale")).not.toBeNull();
	expect(host.textContent).not.toContain("Decision saved");
	await click("Keep private");
	expect(decide).toHaveBeenCalledTimes(3);
	expect(decide).toHaveBeenLastCalledWith(
		expect.objectContaining({
			reviewedChangesThrough: "2026-11-04T09:30:00.000Z",
		}),
	);
	expect(host.textContent).toContain("Decision saved");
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
	await type("textarea", "Hold until Tuesday morning");
	expect(host.querySelector("textarea")!.value).toBe(
		"Hold until Tuesday morning",
	);
	// Paging to card 2 shows a clean field, and returning to card 1 restores the draft.
	await renderCard("decide:card-2:1", "Confirm staging retention?");
	expect(host.querySelector("textarea")!.value).toBe("");
	await renderCard("decide:card-1:1", "Which rollout window should we use?");
	expect(host.querySelector("textarea")!.value).toBe(
		"Hold until Tuesday morning",
	);
	expect(decide).not.toHaveBeenCalled();
	await click("Answer");
	expect(store.has("decide:card-1:1")).toBe(false);
});
