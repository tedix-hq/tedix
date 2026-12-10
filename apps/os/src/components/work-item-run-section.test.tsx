import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	workRunEntries,
	workRunResultText,
	workRunStatus,
} from "./work-item-run";
import { WorkItemRunSection, WorkItemRunView } from "./work-item-run-section";
import {
	reconcileWorkRunDrafts,
	saveWorkRunDraft,
} from "@/lib/work-run-drafts";
import { runnerExecutorName } from "@/lib/work-runners";

const START = Date.parse("2026-11-19T10:00:00.000Z");
const WORK_ITEM_ID = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_ID = "44444444-4444-4444-8444-444444444444";
const CHANGE_REFERENCE =
	"Observed working-tree change in src/a.ts, new lines 12–14";

const useRun = vi.hoisted(() => vi.fn());
vi.mock("@/components/work-item-run", async (importOriginal) => ({
	...(await importOriginal<typeof import("./work-item-run")>()),
	useWorkItemRun: useRun,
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

const page = (element: React.ReactElement) =>
	new DOMParser().parseFromString(renderToStaticMarkup(element), "text/html");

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

describe("WorkItemRunView", () => {
	it("offers the hosted delivery route only when the exact workstation advertises it", () => {
		const hostedRun = run({
			capabilities: {
				steps: "none",
				followUp: false,
				interrupt: false,
				stop: false,
				repositoryFeedback: true,
			},
		});
		const hosted = page(
			<WorkItemRunView run={hostedRun} sessionDelivery="workstation" />,
		);
		expect(hosted.querySelector("textarea")).not.toBeNull();
		expect(hosted.body.textContent).not.toContain("Stop run");
		expect(hosted.body.textContent).not.toContain("Send now");
		expect(
			page(
				<WorkItemRunView run={hostedRun} sessionDelivery="runner" />,
			).querySelector("textarea"),
		).toBeNull();
	});

	it("lists steps oldest first with the follow-up where it was sent", () => {
		const doc = page(
			// The viewer's id alone names their follow-up, as after a reload.
			<WorkItemRunView run={run()} viewerId="user-1" />,
		);
		const rows = [...doc.querySelectorAll("[aria-label='Run steps'] > li")].map(
			(row) => row.textContent ?? "",
		);
		expect(rows).toHaveLength(4);
		expect(rows[0]).toContain("Started");
		expect(rows[1]).toContain("Command");
		expect(rows[1]).toContain("bun test (exit 0)");
		expect(rows[2]).toContain("You: Keep the old column too.");
		expect(rows[2]).toContain("Waiting to be delivered");
		expect(rows[3]).toContain("File change");
		expect(doc.querySelector("textarea")).not.toBeNull();
		expect(doc.body.textContent).toContain("Stop run");
	});

	it("distinguishes delivered and applied follow-ups and names another sender", () => {
		const base = run();
		const doc = page(
			<WorkItemRunView
				run={{
					...base,
					steps: [
						...base.steps,
						{
							seq: 3,
							at: START + 200_000,
							kind: "follow_up",
							text: "Keep the old column too.",
						},
					],
					messages: [
						{
							...base.messages[0]!,
							appliedAt: new Date(START + 200_000).toISOString(),
						},
						{
							...base.messages[0]!,
							id: "77777777-7777-4777-8777-777777777777",
							body: "Review the added lines as well.",
							deliveredAt: new Date(START + 220_000).toISOString(),
						},
						{
							...base.messages[0]!,
							id: "66666666-6666-4666-8666-666666666666",
							kind: "stop",
							body: "",
							senderType: "tedi",
							createdAt: new Date(START + 240_000).toISOString(),
						},
					],
				}}
				viewerId="user-2"
			/>,
		);
		const text = doc.body.textContent ?? "";
		expect(text).toContain("Team member: Keep the old column too.");
		expect(text).toContain("Applied");
		expect(text).toContain("Delivered to the runner");
		expect(text).not.toContain("Waiting to be delivered");
		// The runner's own record of the follow-up is not listed a second time.
		expect(doc.querySelectorAll("[data-run-step='follow_up']")).toHaveLength(0);
		expect(text).toContain("Stop requested by A tedi");
	});

	it("offers no follow-up box or stop once the run has ended", () => {
		const doc = page(
			<WorkItemRunView
				run={run({ live: false })}
				attempt={{
					id: ATTEMPT_ID,
					executorType: "tedi",
					executorId: "tedi-1",
					outcome: "succeeded",
					finishedAt: new Date(START + 180_000).toISOString(),
				}}
			/>,
		);
		expect(doc.querySelector("textarea")).toBeNull();
		expect(doc.querySelector("button")).toBeNull();
		expect(doc.body.textContent).toContain("Not applied: the run ended first");
	});

	it("shows the reported launch identity and keeps a historical run read-only", () => {
		const doc = page(
			<WorkItemRunView
				run={run({
					steps: [
						{
							seq: 0,
							at: START,
							kind: "started",
							text: "Started codex 1.2.3 on Test Mac with model example-model",
						},
					],
				})}
				readOnly
			/>,
		);
		expect(doc.body.textContent).toContain("Test Mac");
		expect(doc.body.textContent).toContain("example-model");
		expect(doc.body.textContent).toContain("RunnerCodex");
		expect(doc.body.textContent).toContain("No routing reason was recorded.");
		expect(doc.querySelector("textarea")).toBeNull();
	});

	it("shows the recorded routing choice even before the runner reports a step", () => {
		const doc = page(
			<WorkItemRunView
				run={run({ steps: [], messages: [] })}
				attempt={{
					id: ATTEMPT_ID,
					executorType: "external_agent",
					executorId: "agent-1",
					outcome: null,
					metadata: {
						routing: {
							executor: "thread-host",
							modelProvider: "codex",
							rule: "important",
							configuredModel: "configured-model",
							model: "actual-model",
							reason:
								"This model was the first available choice for high-risk work.",
						},
					},
				}}
			/>,
		);
		const facts = Object.fromEntries(
			[...doc.querySelectorAll("dt")].map((label) => [
				label.textContent,
				label.nextElementSibling?.textContent?.trim(),
			]),
		);
		expect(facts).toMatchObject({
			Runner: `${runnerExecutorName("thread-host")} (Codex)`,
			Model: "actual-model",
			"Routing rule": "important",
			"Why it was chosen":
				"This model was the first available choice for high-risk work.",
		});
	});

	it("says in plain words why Clef picked the route", () => {
		const doc = page(
			<WorkItemRunView
				run={run({ steps: [], messages: [] })}
				attempt={{
					id: ATTEMPT_ID,
					executorType: "external_agent",
					executorId: "agent-1",
					outcome: null,
					metadata: {
						routing: {
							executor: "codex",
							configuredModel: "fast-example",
							effort: "high",
							decider: "Clef",
							reason: "Clef: Short tasks fits (0.62); best measured route.",
							routeReason: {
								probability: 0.62,
								cutoff: 0.3,
								refused: [
									{
										route: "codex / slow-example",
										why: "its provider is backing off after a refusal",
									},
								],
							},
							clef: { afterAttemptId: "attempt-0" },
						},
					},
				}}
			/>,
		);
		const why = [...doc.querySelectorAll("dt")].find(
			(label) => label.textContent === "Why it was chosen",
		)?.nextElementSibling?.textContent;
		expect(why).toBe(
			"Clef picked Codex on fast-example at high effort because Short tasks fits (0.62); best measured route. It rated this route 62% likely to fit; it needs at least 30%. It left out codex / slow-example (its provider is backing off after a refusal). This was a retry, so Clef chose the route again.",
		);
	});

	it("keeps an empty failed run's reason and next action visible", () => {
		const doc = page(
			<WorkItemRunView
				run={run({ live: false, steps: [], messages: [] })}
				attempt={{
					id: ATTEMPT_ID,
					executorType: "external_agent",
					executorId: "agent-1",
					outcome: "failed",
					summary: "The build command failed.",
				}}
			/>,
		);
		expect(doc.querySelector('[role="status"]')?.textContent).toBe("Failed");
		expect(doc.body.textContent).toContain("The build command failed.");
		expect(doc.body.textContent).toContain("ended without reporting steps");
		expect(doc.body.textContent).toContain("before starting another run");
	});

	it("shows a historical failed run's report in place of the missing-reason fallback", () => {
		const generic =
			"Failed: Attempt failed without a reported reason; inspect its run history.";
		const reason = "The remaining attempt time is far too short for this work.";
		const summary = `${generic}\n\nResult:\n${reason}\nTEDIX_LANE_RESULT {"outcome":"incomplete"}`;
		const doc = page(
			<WorkItemRunView
				run={run({ live: false, steps: [], messages: [] })}
				attempt={{
					id: ATTEMPT_ID,
					executorType: "external_agent",
					executorId: "agent-1",
					outcome: "failed",
					summary,
				}}
			/>,
		);
		const diagnostics = doc.querySelector("pre")?.closest("[hidden]");
		expect(diagnostics).not.toBeNull();
		expect(doc.querySelector("pre")?.textContent).toBe(summary);
		diagnostics?.remove();
		expect(doc.body.textContent).toContain(`Runner report:\n${reason}`);
		expect(doc.body.textContent).not.toContain(generic);
		expect(workRunResultText(generic)).toBe(
			"The run failed without giving a reason. Check its history.",
		);
	});

	it.each([
		["failed", "Failed", "succeeded", "before starting another run"],
		[
			"landed_unverified",
			"Landed, not verified",
			"failed",
			"verify the accepted Work outcome",
		],
	])(
		"separates %s settlement from the earlier runner result",
		(outcome, label, runner, next) => {
			const summary = `Result:\nThe accepted outcome still needs a signed-in check.\nTEDIX_LANE_RESULT {"outcomeText":"The expected result","verificationOutcome":"incomplete"}\nTEDIX_WORK_VERIFIED {"binding":{}}`;
			const doc = page(
				<WorkItemRunView
					run={run({
						live: false,
						messages: [],
						steps: [
							{
								seq: 0,
								at: START,
								kind: "finished",
								text: `Agent run ended: ${runner}`,
							},
						],
					})}
					attempt={{
						id: ATTEMPT_ID,
						executorType: "external_agent",
						executorId: "agent-1",
						outcome,
						summary,
					}}
				/>,
			);
			expect(doc.querySelector('[role="status"]')?.textContent).toBe(label);
			const diagnostics = doc.querySelector("pre")?.closest("[hidden]");
			expect(diagnostics).not.toBeNull();
			expect(doc.querySelector("pre")?.textContent).toBe(summary);
			diagnostics?.remove();
			const text = doc.body.textContent ?? "";
			expect(text).toContain(`The runner reported ${runner}.`);
			expect(text).toContain(
				"The accepted outcome still needs a signed-in check.",
			);
			expect(text).toContain(next);
			expect(text).not.toContain("TEDIX_");
			expect(text).not.toContain("The expected result");
		},
	);

	it("reads a JSON-only or truncated declaration without claiming its goal was delivered", () => {
		expect(
			workRunResultText(
				'Result:\n{"workItemId":"example","outcomeText":"Everything works","outcome":"landed_unverified","unverified":"Check \\"old\\" runs.',
			),
		).toBe('Agent-reported result: landed unverified.\nCheck "old" runs.');
		expect(workRunResultText('Result:\n{"outcomeText":"Everything works')).toBe(
			"The agent reported a result. Check the final run outcome.",
		);
		expect(
			workRunResultText(
				'Failed: "keys": [ Diagnosis found.\nResult:\nAcceptance evidence missing. [\n {"expected":"number"',
			),
		).toBe("Diagnosis found.\nResult:\nAcceptance evidence missing.");
	});

	it("keeps a refused follow-up in the box and clears it once sent", async () => {
		const onSend =
			vi.fn<(body: string, interrupt?: boolean) => Promise<unknown>>();
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const render = (sendError?: unknown) =>
			act(async () =>
				root.render(
					<WorkItemRunView run={run()} onSend={onSend} sendError={sendError} />,
				),
			);
		const submit = () =>
			act(async () => {
				host
					.querySelector("form")!
					.dispatchEvent(
						new Event("submit", { bubbles: true, cancelable: true }),
					);
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
		try {
			await render();
			const textarea = host.querySelector("textarea")!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLTextAreaElement.prototype,
					"value",
				)!.set!.call(textarea, "  Add a test for the last page.  ");
				textarea.dispatchEvent(new Event("input", { bubbles: true }));
			});
			const refusal = Object.assign(new Error("No run is in progress"), {
				code: "CONFLICT",
			});
			onSend.mockRejectedValueOnce(refusal);
			await submit();
			expect(onSend).toHaveBeenCalledExactlyOnceWith(
				"Add a test for the last page.",
				false,
			);
			await render(refusal);
			expect(textarea.value).toContain("Add a test for the last page.");
			expect(host.querySelector('[role="alert"]')?.textContent).toBe(
				"No run is in progress",
			);
			// "Send now" asks for the agent's current step to be stopped.
			onSend.mockResolvedValueOnce({});
			await act(async () => {
				[...host.querySelectorAll("button")]
					.find((button) => button.textContent === "Send now")!
					.click();
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
			expect(onSend).toHaveBeenLastCalledWith(
				"Add a test for the last page.",
				true,
			);
			expect(textarea.value).toBe("");
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});
});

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

describe("workRunStatus", () => {
	const now = new Date(START + 4 * 60_000);

	it("says who is running it and since when", () => {
		expect(
			workRunStatus(
				run(),
				{
					id: ATTEMPT_ID,
					executorType: "tedi",
					executorId: "tedi-1",
					outcome: null,
					startedAt: new Date(START).toISOString(),
				},
				new Map([["tedi:tedi-1", "Miles"]]),
				now,
			),
		).toBe("Running on Miles, started 4m ago");
		expect(workRunStatus(run(), undefined, undefined, now)).toBe(
			"Running, started 4m ago",
		);
	});

	it("tells a finished, a stopped and a silent run apart", () => {
		const attempt = {
			id: ATTEMPT_ID,
			executorType: "tedi",
			executorId: "tedi-1",
			finishedAt: new Date(START + 60_000).toISOString(),
		};
		const ended = run({ live: false });
		expect(
			workRunStatus(ended, { ...attempt, outcome: "failed" }, undefined, now),
		).toBe("Finished 3m ago: failed");
		expect(
			workRunStatus(
				ended,
				{ ...attempt, outcome: "cancelled" },
				undefined,
				now,
			),
		).toBe("Stopped 3m ago");
		expect(
			workRunStatus(
				ended,
				{ ...attempt, outcome: null, finishedAt: null },
				undefined,
				now,
			),
		).toBe("Stopped reporting, last update 1m ago");
	});
});

it("orders entries by time", () => {
	expect(workRunEntries(run()).map((entry) => entry.key)).toEqual([
		"step-0",
		"step-1",
		"message-55555555-5555-4555-8555-555555555555",
		"step-2",
	]);
});

it("renders a historical question as a log entry without alternate answer controls", () => {
	const markup = renderToStaticMarkup(
		<WorkItemRunView
			run={run({
				live: false,
				steps: [{ seq: 0, at: START, kind: "question", text: "Which table?" }],
			})}
		/>,
	);
	expect(markup).toContain("Which table?");
	expect(markup).not.toContain("run-question");
	expect(markup).not.toContain("textarea");
});
