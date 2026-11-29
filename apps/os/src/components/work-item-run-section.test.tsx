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
import { WorkItemRunView } from "./work-item-run-section";

const START = Date.parse("2026-11-19T10:00:00.000Z");
const ATTEMPT_ID = "44444444-4444-4444-8444-444444444444";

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

describe("WorkItemRunView", () => {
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
		expect(rows[2]).toContain("Waiting for the current step to finish");
		expect(rows[3]).toContain("File change");
		expect(doc.querySelector("textarea")).not.toBeNull();
		expect(doc.body.textContent).toContain("Stop run");
	});

	it("names another sender and drops the waiting note once applied", () => {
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
		expect(text).not.toContain("Waiting for the current step");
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
		expect(doc.querySelector("textarea")).toBeNull();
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
		expect(workRunResultText(generic)).toBe(generic);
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
			expect(text).toContain(`Attempt settlement: ${label}`);
			expect(text).toContain(`Runner result before settlement: ${runner}`);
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
			"Agent result recorded; review Attempt settlement.",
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
