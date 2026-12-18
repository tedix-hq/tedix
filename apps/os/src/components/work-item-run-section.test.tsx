import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { WorkItemRunSection } from "./work-item-run-section";
import {
	removeWorkRunDraft,
	reconcileWorkRunDrafts,
	saveWorkRunDraft,
} from "@/lib/work-run-drafts";

const START = Date.parse("2026-11-19T10:00:00.000Z");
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

it("keeps the hosted follow-up ID until the exact Attempt has a delivery receipt", () => {
	const data = new Map<string, string>();
	const storage = {
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => {
			data.set(key, value);
		},
		removeItem: (key: string) => {
			data.delete(key);
		},
	};
	const activity = run();
	const message = activity.messages[0]!;
	saveWorkRunDraft(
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
		reconcileWorkRunDrafts(WORK_ITEM_ID, activity, storage).activeDraft
			?.requestId,
	).toBe(message.id);
	const acknowledged = run({
		messages: [{ ...message, deliveredAt: message.createdAt }],
	});
	expect(
		reconcileWorkRunDrafts(WORK_ITEM_ID, acknowledged, storage)
			.clearedRequestIds,
	).toEqual([message.id]);
});

it("shows no filler rows for facts the run did not report", async () => {
	const attempt = {
		id: ATTEMPT_ID,
		executorType: "external_agent",
		executorId: "agent-1",
		outcome: null,
	};
	useRun.mockReturnValue({
		run: run({ live: false, steps: [], messages: [] }),
		attempt,
		attempts: [attempt],
		send: {},
		stop: {},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
		);
		expect(host.textContent).toContain("Agent");
		expect(host.textContent).not.toMatch(
			/Not reported|Not recorded|No steps reported|Outcome not reported|No routing reason/,
		);
		expect(host.textContent).not.toContain("Model");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("shows the latest step's exact time when its live header fact is focused", async () => {
	const attempt = {
		id: ATTEMPT_ID,
		executorType: "external_agent",
		executorId: "agent-1",
		outcome: null,
	};
	useRun.mockReturnValue({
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
		attempt,
		attempts: [attempt],
		send: {},
		stop: {},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
		);
		const lastStep = Array.from(host.querySelectorAll("dt")).find(
			(term) => term.textContent === "Last step",
		)?.parentElement;
		expect(lastStep?.tabIndex).toBe(0);
		await act(async () => lastStep?.focus());
		expect(document.querySelector('[role="tooltip"]')?.textContent).toMatch(
			/:01:27\b/,
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("shows hours and minutes in Elapsed for a long running attempt", async () => {
	const now = vi
		.spyOn(Date, "now")
		.mockReturnValue(START + 187 * 60_000 + 4_000);
	useRun.mockReturnValue({
		run: run(),
		attempts: [],
		send: {},
		stop: {},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
		);
		const elapsed = Array.from(host.querySelectorAll("dt")).find(
			(label) => label.textContent === "Elapsed",
		);
		expect(elapsed?.nextElementSibling?.textContent).toBe("3h 7m");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		now.mockRestore();
	}
});

it("labels earlier runs with the run outcome and elapsed time", async () => {
	const attempt = {
		id: ATTEMPT_ID,
		executorType: "external_agent",
		executorId: "agent-1",
		attemptNumber: 3,
		outcome: null,
	};
	useRun.mockReturnValue({
		run: run(),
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
		send: {},
		stop: {},
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
		);
		const trigger = host.querySelector<HTMLButtonElement>(
			'[aria-label="Earlier runs"]',
		)!;
		await act(async () => trigger.click());
		const options = Array.from(
			document.querySelectorAll('[role="option"]'),
			(option) => option.textContent,
		);
		expect(options).toContain("Run 2 · Landed, not verified · 14m");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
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
			id: ATTEMPT_ID,
			executorType: "external_agent",
			executorId: "agent-1",
			outcome: null,
			metadata: {
				routing: { rule: "Coding work", reason: "Matched the task kind" },
			},
		};
		useRun.mockReturnValue({
			run: run(),
			attempt,
			attempts: [attempt],
			send: {},
			stop: {},
		});
		const host = document.createElement("div");
		const root = createRoot(host);
		try {
			await act(async () =>
				root.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
			);
			const rule = [...host.querySelectorAll("dt")].find(
				(label) => label.textContent === "Routing rule",
			)?.nextElementSibling;
			expect(rule?.textContent).toBe("Coding work");
			expect(rule?.querySelector("a")?.getAttribute("href") ?? null).toBe(
				canReadRules ? "/account/settings/routing" : null,
			);
			expect(host.textContent).toContain("Matched the task kind");
		} finally {
			await act(async () => root.unmount());
			useContext.mockReset();
		}
	},
);

describe("WorkItemRunSection change feedback", () => {
	it("queues referenced feedback for the displayed Attempt and retries unchanged feedback with the same request ID", async () => {
		const attempt = {
			id: ATTEMPT_ID,
			executorType: "tedi",
			executorId: "tedi-1",
			outcome: null,
		};
		const send = vi
			.fn()
			.mockRejectedValueOnce(new Error("Connection interrupted"))
			.mockRejectedValueOnce(new Error("Connection interrupted"))
			.mockResolvedValue({});
		useRun.mockReturnValue({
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
			stop: {},
		});
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () =>
				root.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
			);
			const panel = host.querySelector<HTMLElement>("[data-attempt]")!;
			expect(panel.closest('[aria-label="Run"]')).not.toBeNull();
			expect(panel.dataset.workItem).toBe(WORK_ITEM_ID);
			expect(panel.dataset.attempt).toBe(ATTEMPT_ID);
			expect(host.querySelector("textarea")).toBeNull();
			await act(async () => panel.querySelector("button")!.click());
			const textarea = host.querySelector("textarea")!;
			const typeFeedback = (value: string) =>
				act(async () => {
					const field = host.querySelector("textarea")!;
					Object.getOwnPropertyDescriptor(
						HTMLTextAreaElement.prototype,
						"value",
					)!.set!.call(field, value);
					field.dispatchEvent(new Event("input", { bubbles: true }));
				});
			await typeFeedback("Keep the original behavior here.");
			expect(send).not.toHaveBeenCalled();
			expect(textarea.value).toBe("Keep the original behavior here.");
			expect(host.textContent).toContain(CHANGE_REFERENCE);
			expect(host.textContent).not.toContain("Send now");
			expect(host.textContent).not.toContain("Stop run");

			const submit = () =>
				act(async () => {
					host
						.querySelector<HTMLButtonElement>('button[type="submit"]')!
						.click();
				});
			await submit();
			await submit();
			expect(send).toHaveBeenCalledTimes(2);
			const original = send.mock.calls[0]?.[0];
			expect(original).toEqual({
				attemptId: ATTEMPT_ID,
				body: `Keep the original behavior here.\n\n${CHANGE_REFERENCE}`,
				interrupt: false,
				repositoryFeedbackRequestId: expect.stringMatching(/^[\da-f-]{36}$/),
			});
			expect(send.mock.calls[1]?.[0]).toEqual(original);
			expect(textarea.value).toBe("Keep the original behavior here.");

			await typeFeedback("Preserve the error behavior here.");
			await submit();
			expect(send.mock.calls[2]?.[0]).toEqual({
				...original,
				body: `Preserve the error behavior here.\n\n${CHANGE_REFERENCE}`,
				repositoryFeedbackRequestId: expect.stringMatching(/^[\da-f-]{36}$/),
			});
			expect(send.mock.calls[2]?.[0].repositoryFeedbackRequestId).not.toBe(
				original.repositoryFeedbackRequestId,
			);
			expect(host.querySelector("textarea")).toBeNull();
			expect(host.textContent).not.toContain(CHANGE_REFERENCE);

			await act(async () => panel.querySelector("button")!.click());
			await typeFeedback("Draft for the original Attempt.");
			const nextAttempt = { ...attempt, id: WORK_ITEM_ID };
			const current = useRun.mock.results.at(-1)?.value;
			useRun.mockReturnValue({
				...current,
				attempt: nextAttempt,
				attempts: [nextAttempt, attempt],
				run: { ...current.run, attemptId: nextAttempt.id },
			});
			await act(async () =>
				root.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
			);
			const recovery = host.querySelector(
				'[aria-label="Change feedback draft"]',
			);
			expect(recovery?.textContent).toContain(
				"Draft for the original Attempt.",
			);
			expect(recovery?.textContent).toContain(CHANGE_REFERENCE);
			expect(recovery?.textContent).toContain("Copy change feedback draft");
			expect(host.querySelector("textarea")).toBeNull();
			expect(host.querySelector('button[type="submit"]')).toBeNull();
			expect(send).toHaveBeenCalledTimes(3);
		} finally {
			act(() => root.unmount());
			host.remove();
			useRun.mockReset();
			globalThis.localStorage?.clear();
		}
	});

	it("recovers drafts and queued input across phone reconnect without duplicating or leaking to a replaced Attempt", async () => {
		globalThis.localStorage?.clear();
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const send = vi.fn().mockRejectedValueOnce(new Error("Offline"));
		const attempt1 = {
			id: ATTEMPT_ID,
			executorType: "external_agent",
			executorId: "codex-runner",
			outcome: null,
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
			live: true,
			messages: [],
			capabilities: {
				steps: "live",
				followUp: true,
				interrupt: true,
				stop: true,
			},
		});
		const makeState = (
			activeRun: ListWorkAttemptStepsResult,
			activeAttempt = attempt1,
		) => ({
			run: activeRun,
			attempt: activeAttempt,
			attempts: [activeAttempt],
			failed: false,
			viewerId: "user-1",
			ownMessageIds: new Set<string>(),
			send: { mutateAsync: send, isPending: false, error: null },
			stop: { mutateAsync: vi.fn(), isPending: false, error: null },
		});
		try {
			useRun.mockReturnValue(makeState(baseRun));
			await act(async () =>
				root.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
			);
			const textarea = host.querySelector("textarea")!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLTextAreaElement.prototype,
					"value",
				)!.set!.call(textarea, "Keep the retry idempotent on phone.");
				textarea.dispatchEvent(new Event("input", { bubbles: true }));
			});
			// First send fails offline; clientRequestId is persisted with the queued draft.
			await act(async () => {
				host
					.querySelector("form")!
					.dispatchEvent(
						new Event("submit", { bubbles: true, cancelable: true }),
					);
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			expect(send).toHaveBeenCalledTimes(1);
			const firstRequestId = send.mock.calls[0]?.[0].clientRequestId as string;
			expect(firstRequestId).toMatch(/^[\da-f-]{36}$/);

			// Phone reloads (unmount + remount): draft and exact clientRequestId are recovered.
			act(() => root.unmount());
			const reloadedRoot = createRoot(host);
			send.mockRejectedValueOnce(new Error("Still offline"));
			await act(async () =>
				reloadedRoot.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
			);
			expect(host.querySelector("textarea")!.value).toBe(
				"Keep the retry idempotent on phone.",
			);
			await act(async () => {
				host
					.querySelector("form")!
					.dispatchEvent(
						new Event("submit", { bubbles: true, cancelable: true }),
					);
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			expect(send).toHaveBeenCalledTimes(2);
			expect(send.mock.calls[1]?.[0].clientRequestId).toBe(firstRequestId);

			// Phone reconnects and server already has the queued message -> draft auto-clears (no duplicate).
			useRun.mockReturnValue(
				makeState({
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
				}),
			);
			await act(async () =>
				reloadedRoot.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
			);
			expect(host.querySelector("textarea")!.value).toBe("");

			// Type a new draft on Attempt 1, then Attempt 1 is replaced by Attempt 2 while offline.
			const textarea2 = host.querySelector("textarea")!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLTextAreaElement.prototype,
					"value",
				)!.set!.call(textarea2, "Only for Attempt 1.");
				textarea2.dispatchEvent(new Event("input", { bubbles: true }));
			});
			useRun.mockReturnValue(
				makeState({ ...baseRun, attemptId: attempt2.id }, attempt2),
			);
			await act(async () =>
				reloadedRoot.render(<WorkItemRunSection itemId={WORK_ITEM_ID} />),
			);
			expect(host.querySelector("textarea")!.value).toBe("");
			const recovery = host.querySelector('[aria-label="Follow-up draft"]');
			expect(recovery?.textContent).toContain("Only for Attempt 1.");
			expect(send).toHaveBeenCalledTimes(2);
			act(() => reloadedRoot.unmount());
		} finally {
			host.remove();
			useRun.mockReset();
			globalThis.localStorage?.clear();
		}
	});
});

describe("WorkItemRunSection exact session states", () => {
	const exactAttempt = {
		id: ATTEMPT_ID,
		canFollowUp: false,
		delivery: "runner" as const,
	};
	const renderSection = async (state: Record<string, unknown>) => {
		useRun.mockReturnValue({ send: {}, stop: {}, attempts: [], ...state });
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		await act(async () =>
			root.render(
				<WorkItemRunSection
					itemId={WORK_ITEM_ID}
					exactAttempt={exactAttempt}
				/>,
			),
		);
		return {
			host,
			cleanup: async () => {
				await act(async () => root.unmount());
				host.remove();
			},
		};
	};

	it("shows a skeleton, not text, while the session run loads", async () => {
		const { host, cleanup } = await renderSection({ run: undefined });
		try {
			expect(host.querySelector('[aria-label="Loading run"]')).not.toBeNull();
			expect(host.textContent).not.toContain("Loading session activity");
		} finally {
			await cleanup();
		}
	});

	it("offers Retry and a link to the task when the run does not match", async () => {
		const retry = vi.fn();
		const { host, cleanup } = await renderSection({
			run: run({ attemptId: "99999999-9999-4999-8999-999999999999" }),
			retry,
			retrying: false,
		});
		try {
			const link = host.querySelector(`a[href="/work/items/${WORK_ITEM_ID}"]`);
			expect(link?.textContent).toBe("Open the task");
			const button = [...host.querySelectorAll("button")].find(
				(node) => node.textContent === "Retry",
			);
			await act(async () => button?.click());
			expect(retry).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("keeps the exact Attempt's saved draft recoverable when the run does not match", async () => {
		const otherAttemptId = "99999999-9999-4999-8999-999999999999";
		const text = "Draft for this session.";
		saveWorkRunDraft(WORK_ITEM_ID, {
			attemptId: ATTEMPT_ID,
			text,
			reference: CHANGE_REFERENCE,
			updatedAt: START,
		});
		const { host, cleanup } = await renderSection({
			run: run({ attemptId: otherAttemptId }),
		});
		try {
			const recovery = host.querySelector(
				'[aria-label="Change feedback draft"]',
			);
			expect(recovery?.textContent).toContain(`${text}\n\n${CHANGE_REFERENCE}`);
			expect(recovery?.textContent).toContain("Copy change feedback draft");
			const dismiss = [...recovery!.querySelectorAll("button")].find(
				(button) => button.textContent === "Dismiss draft",
			);
			expect(dismiss).toBeDefined();
			await act(async () => dismiss?.click());
			expect(recovery?.isConnected).toBe(false);
			expect(host.textContent).toContain(
				"This session’s Work run is unavailable",
			);
		} finally {
			await cleanup();
			removeWorkRunDraft(WORK_ITEM_ID, ATTEMPT_ID);
		}
	});
});
