import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { forgetSignedInDeviceData } from "@/lib/sign-out-cleanup";
import { WorkItemRunSection } from "./work-item-run-section";
import {
	reconcileWorkRunDrafts,
	saveWorkRunDraft,
} from "@/lib/work-run-drafts";

const START = Date.parse("2026-11-19T10:00:00.000Z");
const ACCOUNT = "test-account";
const WORK_ITEM_ID = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_ID = "44444444-4444-4444-8444-444444444444";
const CHANGE_REFERENCE =
	"Observed working-tree change in src/a.ts, new lines 12–14";

const useRun = vi.hoisted(() => vi.fn());
const useContext = vi.hoisted(() => vi.fn());
vi.mock("@/lib/use-os-preferences", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/use-os-preferences")>()),
	useOsOperationalContext: () => useContext() ?? {},
}));
vi.mock("@/components/work-item-run", async (importOriginal) => ({
	...(await importOriginal<typeof import("./work-item-run")>()),
	useWorkItemRun: useRun,
}));
vi.mock("@/components/workstation-preview-panel", () => ({
	WorkstationPreviewPanel: () => null,
}));
vi.mock("@/components/workstation-inspection-panel", () => ({
	WorkstationInspectionPanel: ({
		workItemId,
		attemptId,
		onReference,
	}: {
		workItemId: string;
		attemptId: string;
		onReference?: (reference: string) => void;
	}) => (
		<div data-work-item={workItemId} data-attempt={attemptId}>
			{onReference ? (
				<button type="button" onClick={() => onReference(CHANGE_REFERENCE)}>
					Reference lines
				</button>
			) : null}
		</div>
	),
}));

const run = (
	overrides: Partial<ListWorkAttemptStepsResult> = {},
): ListWorkAttemptStepsResult => ({
	attemptId: ATTEMPT_ID,
	live: true,
	steps: [
		{ seq: 0, at: START, kind: "started", text: "The agent started." },
		{ seq: 1, at: START + 60_000, kind: "command", text: "bun test (exit 0)" },
		{ seq: 2, at: START + 180_000, kind: "file_change", text: "src/a.ts" },
	],
	messages: [
		{
			id: "55555555-5555-4555-8555-555555555555",
			kind: "follow_up",
			body: "Keep the old column too.",
			senderType: "user",
			senderId: "user-1",
			interrupt: false,
			createdAt: new Date(START + 120_000).toISOString(),
			deliveredAt: null,
			appliedAt: null,
		},
	],
	...overrides,
});

const OTHER_ATTEMPT_ID = "99999999-9999-4999-8999-999999999999";
const REQUEST_ID = /^[\da-f-]{36}$/;

const baseAttempt = {
	id: ATTEMPT_ID,
	executorType: "external_agent",
	executorId: "agent-1",
	outcome: null,
};

const mounted: Array<{ host: HTMLElement; unmount: () => Promise<void> }> = [];

afterEach(async () => {
	for (const entry of mounted.splice(0)) await entry.unmount();
	useRun.mockReset();
	useContext.mockReset();
	globalThis.localStorage?.clear();
});

const useRunState = (state: Record<string, unknown> = {}) =>
	useRun.mockReturnValue({
		run: run(),
		attempt: baseAttempt,
		attempts: [baseAttempt],
		send: {},
		stop: {},
		...state,
	});

const mount = async (
	props: Partial<ComponentProps<typeof WorkItemRunSection>> = {},
) => {
	const host = document.createElement("div");
	document.body.append(host);
	let root = createRoot(host);
	let subject = ACCOUNT;
	const element = () => (
		<OsIdentityContext.Provider
			value={{ name: "Test member", email: "", subject }}
		>
			<WorkItemRunSection itemId={WORK_ITEM_ID} {...props} />
		</OsIdentityContext.Provider>
	);
	await act(async () => root.render(element()));
	const entry = {
		host,
		rerender: (nextSubject = subject) => {
			subject = nextSubject;
			return act(async () => root.render(element()));
		},
		remount: async () => {
			act(() => root.unmount());
			root = createRoot(host);
			await act(async () => root.render(element()));
		},
		unmount: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
	mounted.push(entry);
	return entry;
};

const fact = (host: HTMLElement, label: string) =>
	[...host.querySelectorAll("dt")].find((term) => term.textContent === label);

const typeInto = (host: HTMLElement, value: string) =>
	act(async () => {
		const field = host.querySelector("textarea")!;
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});

it("keeps the hosted follow-up ID until the exact Attempt has a delivery receipt", () => {
	const data = new Map<string, string>();
	const storage = {
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => void data.set(key, value),
		removeItem: (key: string) => void data.delete(key),
	};
	const activity = run();
	const message = activity.messages[0]!;
	saveWorkRunDraft(
		ACCOUNT,
		WORK_ITEM_ID,
		{
			attemptId: ATTEMPT_ID,
			text: message.body,
			requestId: message.id,
			queued: true,
			requiresDelivery: true,
			updatedAt: START,
		},
		storage,
	);
	expect(
		reconcileWorkRunDrafts(ACCOUNT, WORK_ITEM_ID, activity, storage).activeDraft
			?.requestId,
	).toBe(message.id);
	const acknowledged = run({
		messages: [{ ...message, deliveredAt: message.createdAt }],
	});
	expect(
		reconcileWorkRunDrafts(ACCOUNT, WORK_ITEM_ID, acknowledged, storage)
			.clearedRequestIds,
	).toEqual([message.id]);
});

it("restores unsent text on reload only for its account and clears it on sign-out", async () => {
	useRunState();
	const legacyKey = `tedix:work-run-drafts:v1:${WORK_ITEM_ID}`;
	localStorage.setItem(
		legacyKey,
		JSON.stringify({
			[ATTEMPT_ID]: {
				attemptId: ATTEMPT_ID,
				text: "Unowned text",
				updatedAt: START,
			},
		}),
	);
	const { host, remount, rerender } = await mount();
	const text = () => host.querySelector("textarea")?.value;

	expect(text()).toBe("");
	await typeInto(host, "Unsent follow-up");
	await remount();
	expect(text()).toBe("Unsent follow-up");

	await rerender("another-account");
	expect(text()).toBe("");
	await remount();
	expect(text()).toBe("");

	forgetSignedInDeviceData();
	expect(localStorage.getItem(legacyKey)).toBeNull();
	await rerender(ACCOUNT);
	expect(text()).toBe("");
});

it("shows no filler rows for facts the run did not report", async () => {
	useRunState({ run: run({ live: false, steps: [], messages: [] }) });
	const { host } = await mount();
	expect(host.textContent).toContain("Agent");
	expect(host.textContent).not.toMatch(
		/Not reported|Not recorded|No steps reported|Outcome not reported|No routing reason/,
	);
	expect(host.textContent).not.toContain("Model");
});

it("formats the answer in the run activity and keeps a plain preview of a long report", async () => {
	const answer = "Total spent: **EUR 85**.";
	const details = "More detail about the fictional receipts. "
		.repeat(10)
		.trim();
	useRunState({
		attempt: {
			...baseAttempt,
			outcome: "succeeded",
			summary: `${answer}\n${details}`,
		},
		run: run({
			live: false,
			steps: [
				{ seq: 0, at: START, kind: "command", text: "rg --glob '**/*.txt'" },
				{ seq: 1, at: START, kind: "finished", text: answer },
			],
		}),
	});
	const { host } = await mount();

	expect(host.querySelector(".line-clamp-3")?.textContent).toContain(
		"Total spent: EUR 85.",
	);
	expect(
		host.querySelector('[data-run-step="finished"] strong')?.textContent,
	).toBe("EUR 85");
	expect(
		host.querySelector('[data-run-step="command"]')?.textContent,
	).toContain("'**/*.txt'");

	const expand = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Show full report",
	);
	expect(expand).toBeDefined();
	await act(async () => expand?.click());
	expect(host.querySelector(".line-clamp-3")).toBeNull();
	expect(host.querySelector(".chat-markdown strong")?.textContent).toBe(
		"EUR 85",
	);
	expect(host.textContent).toContain(details);
});

it("shows the latest step's exact time when its live header fact is focused", async () => {
	useRunState({
		run: run({
			steps: [
				{ seq: 0, at: START, kind: "started", text: "The agent started." },
				{
					seq: 1,
					at: START + 87_000,
					kind: "command",
					text: "Checked the result.",
				},
			],
		}),
	});
	const { host } = await mount();
	const lastStep = fact(host, "Last step")?.parentElement;
	expect(lastStep?.tabIndex).toBe(0);
	await act(async () => lastStep?.focus());
	expect(document.querySelector('[role="tooltip"]')?.textContent).toMatch(
		/:01:27\b/,
	);
});

it("shows hours and minutes in Elapsed for a long running attempt", async () => {
	const now = vi
		.spyOn(Date, "now")
		.mockReturnValue(START + 187 * 60_000 + 4_000);
	try {
		useRunState({ attempt: undefined, attempts: [] });
		const { host } = await mount();
		expect(fact(host, "Elapsed")?.nextElementSibling?.textContent).toBe(
			"3h 7m",
		);
	} finally {
		now.mockRestore();
	}
});

it("labels earlier runs with the run outcome and elapsed time", async () => {
	const attempt = { ...baseAttempt, attemptNumber: 3 };
	useRunState({
		attempt,
		attempts: [
			attempt,
			{
				...attempt,
				id: "22222222-2222-4222-8222-222222222222",
				attemptNumber: 2,
				outcome: "landed_unverified",
				startedAt: new Date(START).toISOString(),
				finishedAt: new Date(START + 14 * 60_000).toISOString(),
			},
		],
	});
	const { host } = await mount();
	await act(async () =>
		host
			.querySelector<HTMLButtonElement>('[aria-label="Earlier runs"]')!
			.click(),
	);
	expect(
		Array.from(
			document.querySelectorAll('[role="option"]'),
			(o) => o.textContent,
		),
	).toContain("Run 2 · Change saved, not checked · 14m");
});

it.each([true, false])(
	"shows the routing rule on a live run with rules read access %s",
	async (canReadRules) => {
		useContext.mockReturnValue({
			data: {
				authority: { permissions: canReadRules ? ["tedis:read"] : [] },
			},
		});
		const attempt = {
			...baseAttempt,
			metadata: {
				routing: { rule: "Coding work", reason: "Matched the task kind" },
			},
		};
		useRunState({ attempt, attempts: [attempt] });
		const { host } = await mount();
		const rule = fact(host, "Routing rule")?.nextElementSibling;
		expect(rule?.textContent).toBe("Coding work");
		expect(rule?.querySelector("a")?.getAttribute("href") ?? null).toBe(
			canReadRules ? "/account/settings/routing" : null,
		);
		expect(host.textContent).toContain("Matched the task kind");
	},
);

it("offers Stop for the displayed tedi run without a composer and shows the confirmed end", async () => {
	const attempt = {
		...baseAttempt,
		executorType: "tedi",
		executorId: "tedi-1",
	};
	const stop = vi.fn().mockResolvedValue({});
	const activity = run({
		steps: [],
		messages: [],
		capabilities: {
			steps: "none",
			followUp: false,
			interrupt: false,
			stop: true,
		},
	});
	useRunState({ run: activity, attempt, stop: { mutateAsync: stop } });
	const { host, rerender } = await mount();
	const stopButton = (root: ParentNode) =>
		[...root.querySelectorAll("button")].find(
			(button) => button.textContent === "Stop run",
		);
	expect(host.querySelector("textarea")).toBeNull();
	await act(async () => stopButton(host)!.click());
	expect(stop).not.toHaveBeenCalled();
	await act(async () =>
		stopButton(document.querySelector('[role="alertdialog"]')!)!.click(),
	);
	expect(stop).toHaveBeenCalledExactlyOnceWith(ATTEMPT_ID);

	useRunState({
		run: { ...activity, live: false },
		attempt: { ...attempt, outcome: "cancelled" },
	});
	await rerender();
	expect(host.querySelector('[role="status"]')?.textContent).toBe("Stopped");
	expect(stopButton(host)).toBeUndefined();
});

describe("WorkItemRunSection change feedback", () => {
	it("queues referenced feedback for the displayed Attempt and retries unchanged feedback with the same request ID", async () => {
		const attempt = {
			...baseAttempt,
			executorType: "tedi",
			executorId: "tedi-1",
		};
		const send = vi
			.fn()
			.mockRejectedValueOnce(new Error("Connection interrupted"))
			.mockRejectedValueOnce(new Error("Connection interrupted"))
			.mockResolvedValue({});
		const state = {
			run: run({
				capabilities: {
					steps: "live",
					followUp: false,
					repositoryFeedback: true,
					interrupt: false,
					stop: false,
				},
			}),
			attempt,
			attempts: [attempt],
			send: { mutateAsync: send },
		};
		useRunState(state);
		const { host, rerender } = await mount();
		const panel = host.querySelector<HTMLElement>("[data-attempt]")!;
		expect(panel.dataset.attempt).toBe(ATTEMPT_ID);
		expect(host.querySelector("textarea")).toBeNull();
		await act(async () => panel.querySelector("button")!.click());
		await typeInto(host, "Keep the original behavior here.");
		expect(send).not.toHaveBeenCalled();
		expect(host.textContent).toContain(CHANGE_REFERENCE);
		expect(host.textContent).not.toContain("Send now");
		expect(host.textContent).not.toContain("Stop run");

		const submit = () =>
			act(async () =>
				host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
			);
		await submit();
		await submit();
		expect(send).toHaveBeenCalledTimes(2);
		const original = send.mock.calls[0]?.[0];
		expect(original).toEqual({
			attemptId: ATTEMPT_ID,
			body: `Keep the original behavior here.\n\n${CHANGE_REFERENCE}`,
			interrupt: false,
			repositoryFeedbackRequestId: expect.stringMatching(REQUEST_ID),
		});
		expect(send.mock.calls[1]?.[0]).toEqual(original);
		expect(host.querySelector("textarea")!.value).toBe(
			"Keep the original behavior here.",
		);

		await typeInto(host, "Preserve the error behavior here.");
		await submit();
		const changed = send.mock.calls[2]?.[0];
		expect(changed.body).toBe(
			`Preserve the error behavior here.\n\n${CHANGE_REFERENCE}`,
		);
		expect(changed.repositoryFeedbackRequestId).toMatch(REQUEST_ID);
		expect(changed.repositoryFeedbackRequestId).not.toBe(
			original.repositoryFeedbackRequestId,
		);
		expect(host.querySelector("textarea")).toBeNull();
		expect(host.textContent).not.toContain(CHANGE_REFERENCE);

		await act(async () => panel.querySelector("button")!.click());
		await typeInto(host, "Draft for the original Attempt.");
		const nextAttempt = { ...attempt, id: WORK_ITEM_ID };
		useRunState({
			...state,
			attempt: nextAttempt,
			attempts: [nextAttempt, attempt],
			run: { ...state.run, attemptId: nextAttempt.id },
		});
		await rerender();
		const recovery = host.querySelector('[aria-label="Change feedback draft"]');
		expect(recovery?.textContent).toContain("Draft for the original Attempt.");
		expect(recovery?.textContent).toContain(CHANGE_REFERENCE);
		expect(recovery?.textContent).toContain("Copy change feedback draft");
		expect(host.querySelector("textarea")).toBeNull();
		expect(host.querySelector('button[type="submit"]')).toBeNull();
		expect(send).toHaveBeenCalledTimes(3);
	});

	it("recovers drafts and queued input across phone reconnect without duplicating or leaking to a replaced Attempt", async () => {
		const send = vi.fn().mockRejectedValueOnce(new Error("Offline"));
		const attempt1 = {
			...baseAttempt,
			executorId: "codex-runner",
			startedAt: new Date(START).toISOString(),
			runtimeState: "running",
			attemptNumber: 1,
		};
		const attempt2 = {
			...attempt1,
			id: "88888888-8888-4888-8888-888888888888",
			attemptNumber: 2,
		};
		const baseRun = run({
			attemptId: ATTEMPT_ID,
			messages: [],
			capabilities: {
				steps: "live",
				followUp: true,
				interrupt: true,
				stop: true,
			},
		});
		const showRun = (
			activeRun: ListWorkAttemptStepsResult,
			attempt = attempt1,
		) =>
			useRunState({
				run: activeRun,
				attempt,
				attempts: [attempt],
				send: { mutateAsync: send, isPending: false, error: null },
				stop: { mutateAsync: vi.fn(), isPending: false, error: null },
			});
		const submit = (host: HTMLElement) =>
			act(async () => {
				host
					.querySelector("form")!
					.dispatchEvent(
						new Event("submit", { bubbles: true, cancelable: true }),
					);
				await new Promise((resolve) => setTimeout(resolve, 10));
			});

		showRun(baseRun);
		const { host, rerender, remount } = await mount();
		await typeInto(host, "Keep the retry idempotent on phone.");
		await submit(host);
		expect(send).toHaveBeenCalledTimes(1);
		const firstRequestId = send.mock.calls[0]?.[0].clientRequestId as string;
		expect(firstRequestId).toMatch(REQUEST_ID);

		send.mockRejectedValueOnce(new Error("Still offline"));
		await remount();
		expect(host.querySelector("textarea")!.value).toBe(
			"Keep the retry idempotent on phone.",
		);
		await submit(host);
		expect(send).toHaveBeenCalledTimes(2);
		expect(send.mock.calls[1]?.[0].clientRequestId).toBe(firstRequestId);

		showRun({
			...baseRun,
			messages: [
				{
					id: firstRequestId,
					kind: "follow_up",
					body: "Keep the retry idempotent on phone.",
					senderType: "user",
					senderId: "user-1",
					interrupt: false,
					createdAt: new Date(START + 30_000).toISOString(),
					deliveredAt: null,
					appliedAt: null,
				},
			],
		});
		await rerender();
		expect(host.querySelector("textarea")!.value).toBe("");

		await typeInto(host, "Only for Attempt 1.");
		showRun({ ...baseRun, attemptId: attempt2.id }, attempt2);
		await rerender();
		expect(host.querySelector("textarea")!.value).toBe("");
		expect(
			host.querySelector('[aria-label="Follow-up draft"]')?.textContent,
		).toContain("Only for Attempt 1.");
		expect(send).toHaveBeenCalledTimes(2);
	});
});

describe("WorkItemRunSection exact session states", () => {
	const mountExact = (state: Record<string, unknown>) => {
		useRunState({ attempt: undefined, attempts: [], ...state });
		return mount({
			exactAttempt: {
				id: ATTEMPT_ID,
				canFollowUp: false,
				delivery: "runner" as const,
			},
		});
	};

	it("shows a skeleton, not text, while the session run loads", async () => {
		const { host } = await mountExact({ run: undefined });
		expect(host.querySelector('[aria-label="Loading run"]')).not.toBeNull();
		expect(host.textContent).not.toContain("Loading session activity");
	});

	it("offers Retry and a link to the task when the run does not match", async () => {
		const retry = vi.fn();
		const { host } = await mountExact({
			run: run({ attemptId: OTHER_ATTEMPT_ID }),
			retry,
			retrying: false,
		});
		expect(
			host.querySelector(`a[href="/work/items/${WORK_ITEM_ID}"]`)?.textContent,
		).toBe("Open the task");
		const button = [...host.querySelectorAll("button")].find(
			(node) => node.textContent === "Try again",
		);
		await act(async () => button?.click());
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it("keeps the exact Attempt's saved draft recoverable when the run does not match", async () => {
		const text = "Draft for this session.";
		saveWorkRunDraft(ACCOUNT, WORK_ITEM_ID, {
			attemptId: ATTEMPT_ID,
			text,
			reference: CHANGE_REFERENCE,
			updatedAt: START,
		});
		const { host } = await mountExact({
			run: run({ attemptId: OTHER_ATTEMPT_ID }),
		});
		const recovery = host.querySelector('[aria-label="Change feedback draft"]');
		expect(recovery?.textContent).toContain(`${text}\n\n${CHANGE_REFERENCE}`);
		expect(recovery?.textContent).toContain("Copy change feedback draft");
		const dismiss = [...recovery!.querySelectorAll("button")].find(
			(button) => button.textContent === "Dismiss draft",
		);
		await act(async () => dismiss?.click());
		expect(recovery?.isConnected).toBe(false);
		expect(host.textContent).toContain(
			"This session’s Work run is unavailable",
		);
	});
});
