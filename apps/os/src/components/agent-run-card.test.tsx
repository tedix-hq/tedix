import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	AgentRunCardView,
	type AgentRunTaskLinkProps,
} from "./agent-run-card-view";

const START = Date.now() - 10 * 60_000;
const agentRun = {
	workItemId: "11111111-1111-4111-8111-111111111111",
	title: "Fix paging",
	executor: "codex",
};
const TaskLink = ({ params, children }: AgentRunTaskLinkProps) => (
	<a href={`/work/items/${params.workItemId}`}>{children}</a>
);
const run = (
	steps: number,
	overrides: Partial<ListWorkAttemptStepsResult> = {},
): ListWorkAttemptStepsResult => ({
	attemptId: "44444444-4444-4444-8444-444444444444",
	live: true,
	steps: Array.from({ length: steps }, (_, seq) => ({
		seq,
		at: START + seq * 1_000,
		kind: "message" as const,
		text: `Step ${seq}`,
	})),
	messages: [],
	...overrides,
});

async function mount(element: React.ReactElement) {
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	await act(async () => root.render(element));
	return {
		host,
		rerender: (next: React.ReactElement) => act(async () => root.render(next)),
		unmount: () => {
			act(() => root.unmount());
			host.remove();
		},
	};
}

describe("AgentRunCardView", () => {
	it("says a queued run waits for usage, not for a computer", async () => {
		const { host, unmount } = await mount(
			<AgentRunCardView
				agentRun={agentRun}
				run={run(0, {
					live: false,
					attemptId: null,
					usageHold: {
						explanation: "Codex waits for its **weekly allowance**.",
						retryAt: "2026-12-29T17:49:00.000Z",
					},
				})}
				LinkComponent={TaskLink}
			/>,
		);
		expect(host.textContent).toContain("Waiting for usage allowance");
		expect(host.textContent).toContain("Codex waits for its weekly allowance.");
		expect(host.textContent).not.toContain("**");
		expect(host.textContent).not.toMatch(/waiting for a computer/i);
		unmount();
	});

	it("identifies the executor only after admission", async () => {
		const { host, rerender, unmount } = await mount(
			<AgentRunCardView
				agentRun={agentRun}
				run={run(0, { live: false, attemptId: null })}
				LinkComponent={TaskLink}
			/>,
		);
		const executor = () =>
			host.querySelector("[data-slot=agent-run-executor]")?.textContent;
		expect(executor()).not.toMatch(/codex/i);
		await rerender(
			<AgentRunCardView
				agentRun={agentRun}
				run={run(1)}
				attempt={{
					id: "44444444-4444-4444-8444-444444444444",
					executorType: "external_agent",
					executorId: "x",
					outcome: null,
					metadata: { machineName: "Aaron's MacBook" },
				}}
				LinkComponent={TaskLink}
			/>,
		);
		expect(executor()).toMatch(/codex/i);
		expect(executor()).toContain("Aaron's MacBook");
		unmount();
	});

	it("submits once per press and retries an interrupt against the same Attempt and key", async () => {
		const active = run(1);
		const onInterrupt = vi
			.fn(async (_message: { clientRequestId: string }) => ({}))
			.mockRejectedValueOnce(new Error("Delivery unconfirmed"));
		const onStop = vi.fn(async () => ({}));
		const { host, rerender, unmount } = await mount(
			<AgentRunCardView
				agentRun={agentRun}
				run={active}
				onInterrupt={onInterrupt}
				onStop={onStop}
				LinkComponent={TaskLink}
			/>,
		);
		const trigger = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Interrupt",
		);
		await act(async () => trigger?.click());
		const field = host.querySelector("textarea")!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!.call(field, " Switch to cursor pagination ");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const submit = () =>
			host
				.querySelector("form")!
				.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
		await act(async () => {
			submit();
			submit();
		});
		expect(onInterrupt).toHaveBeenCalledExactlyOnceWith({
			attemptId: active.attemptId,
			body: "Switch to cursor pagination",
			interrupt: true,
			clientRequestId: expect.any(String),
		});
		expect(host.querySelector('[role="alert"]')?.textContent).toBe(
			"Delivery unconfirmed",
		);
		window.dispatchEvent(new Event("online"));
		window.dispatchEvent(new Event("online"));
		expect(onInterrupt).toHaveBeenCalledTimes(1);
		await act(async () => {
			submit();
		});
		expect(onInterrupt).toHaveBeenCalledTimes(2);
		expect(onInterrupt.mock.calls[1]).toEqual(onInterrupt.mock.calls[0]);
		expect(onStop).not.toHaveBeenCalled();
		expect(host.querySelector("textarea")).toBeNull();
		expect(host.textContent).toContain("Message sent");
		const [request] = onInterrupt.mock.calls[1]!;
		const deliveredAt = new Date().toISOString();
		const receipt = (appliedAt: string | null) => (
			<AgentRunCardView
				agentRun={agentRun}
				run={run(1, {
					capabilities: {
						steps: "live",
						followUp: false,
						interrupt: false,
						stop: false,
					},
					messages: [
						{
							id: request.clientRequestId,
							body: "Switch to cursor pagination",
							kind: "follow_up",
							interrupt: true,
							senderType: "user",
							senderId: "viewer",
							createdAt: deliveredAt,
							deliveredAt,
							appliedAt,
						},
					],
				})}
				onInterrupt={onInterrupt}
				onStop={onStop}
				LinkComponent={TaskLink}
			/>
		);
		await rerender(receipt(null));
		expect(host.textContent).toContain("Delivered to the agent");
		expect(host.textContent).not.toContain("Message applied");
		expect(host.textContent).not.toMatch(/Follow up|Interrupt|Stop run/);
		await rerender(receipt(deliveredAt));
		expect(host.textContent).toContain("Message applied");
		expect(onInterrupt).toHaveBeenCalledTimes(2);
		unmount();
	});

	it("requires a fresh stop confirmation after the selected run becomes stale", async () => {
		const onStop = vi.fn(async () => ({}));
		const card = (stale: boolean) => (
			<AgentRunCardView
				agentRun={agentRun}
				run={run(1)}
				stale={stale}
				onStop={onStop}
				LinkComponent={TaskLink}
			/>
		);
		const { host, rerender, unmount } = await mount(card(false));
		const openStop = () =>
			act(async () => {
				[...host.querySelectorAll("button")]
					.find((button) => button.textContent === "Stop run")!
					.click();
			});
		const openDialog = () =>
			document.querySelector('[role="alertdialog"][data-open]');
		try {
			await openStop();
			expect(openDialog()).not.toBeNull();
			await rerender(card(true));
			await rerender(card(false));
			expect(openDialog()).toBeNull();
			expect(onStop).not.toHaveBeenCalled();
			await openStop();
			expect(openDialog()).not.toBeNull();
		} finally {
			unmount();
		}
	});

	it("shows Done and removes Stop as soon as the runner's final step arrives", async () => {
		const active = run(1);
		const attempt = {
			id: active.attemptId!,
			executorType: "external_agent",
			executorId: "x",
			runtimeState: "running",
			outcome: null,
		};
		const onStop = vi.fn();
		const card = (
			result: ListWorkAttemptStepsResult,
			outcome: string | null,
		) => (
			<AgentRunCardView
				agentRun={agentRun}
				run={result}
				attempt={{ ...attempt, outcome }}
				onStop={onStop}
				LinkComponent={TaskLink}
			/>
		);
		const { host, rerender, unmount } = await mount(card(active, null));
		try {
			const status = () =>
				host.querySelector("[data-slot=agent-run-status]")?.textContent;
			expect(status()).toMatch(/^Running/);
			const stop = () =>
				[...host.querySelectorAll("button")].find(
					(button) => button.textContent === "Stop run",
				);
			await act(async () => stop()!.click());
			const finished = run(1, {
				steps: [
					...active.steps,
					{ seq: 1, at: START + 1_000, kind: "finished", text: "Run ended" },
				],
			});
			await rerender(card(finished, null));
			expect(status()).toBe("Done");
			expect(stop()).toBeUndefined();
			expect(
				document.querySelector('[role="alertdialog"][data-open]'),
			).toBeNull();
			expect(onStop).not.toHaveBeenCalled();
			await rerender(card({ ...finished, live: false }, "failed"));
			expect(status()).toMatch(/^Failed/);
			expect(stop()).toBeUndefined();
		} finally {
			unmount();
		}
	});

	it("shows the finished run's model, elapsed time and repository commit", async () => {
		const sha = "a".repeat(40);
		const { host, unmount } = await mount(
			<AgentRunCardView
				agentRun={agentRun}
				run={run(1, { live: false })}
				attempt={{
					id: "44444444-4444-4444-8444-444444444444",
					executorType: "external_agent",
					executorId: "x",
					outcome: "succeeded",
					startedAt: "2026-12-11T10:00:00.000Z",
					finishedAt: "2026-12-11T10:03:04.000Z",
					metadata: {
						runnerTelemetry: { model: "claude-sonnet-5-5" },
						settlement: {
							mode: "existing_commits",
							commitShas: [sha],
							repository: "acme/app",
						},
					},
				}}
				LinkComponent={TaskLink}
			/>,
		);
		const facts = host.querySelector(
			"[data-slot=agent-run-facts]",
		)?.textContent;
		expect(facts).toContain("claude-sonnet-5-5");
		expect(facts).toContain("3m 04s");
		expect(
			host.querySelector(`a[href="https://github.com/acme/app/commit/${sha}"]`),
		).not.toBeNull();
		unmount();
	});
});
