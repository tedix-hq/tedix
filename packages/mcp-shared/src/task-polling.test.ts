import { describe, expect, it, vi } from "vite-plus/test";
import { type McpTaskMethod, pollMcpTask } from "./task-polling";

type Call = { method: McpTaskMethod; params: Record<string, unknown> };

const ISO = "2026-09-29T00:00:00.000Z";

function state(
	status: string,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		resultType: "complete",
		taskId: "t1",
		status,
		createdAt: ISO,
		lastUpdatedAt: ISO,
		ttlMs: null,
		...extra,
	};
}

/**
 * Scripted server: `tasks/get` answers come from `gets` in order (a function
 * entry may throw); update/cancel acknowledge. A virtual clock advances only
 * through `sleep`, so waits are observable and tests run instantly.
 */
function harness(
	gets: Array<Record<string, unknown> | (() => never)>,
	opts: { onGet?: (index: number) => void } = {},
) {
	const calls: Call[] = [];
	const sleeps: number[] = [];
	let clock = 0;
	let getIndex = 0;
	const request = vi.fn(
		async (method: McpTaskMethod, params: Record<string, unknown>) => {
			calls.push({ method, params });
			if (method === "tasks/get") {
				const index = getIndex++;
				opts.onGet?.(index);
				const next = gets[Math.min(index, gets.length - 1)];
				if (typeof next === "function") return next();
				return next;
			}
			return { resultType: "complete" };
		},
	);
	return {
		calls,
		sleeps,
		request,
		now: () => clock,
		sleep: async (ms: number) => {
			sleeps.push(ms);
			clock += ms;
		},
	};
}

describe("pollMcpTask input_required rounds", () => {
	it("answers only newly observed requests across rounds, then completes", async () => {
		const h = harness([
			state("input_required", { inputRequests: { a: { q: 1 } } }),
			// `a` is still listed while the server processes it: not re-offered.
			state("input_required", {
				inputRequests: { a: { q: 1 }, b: { q: 2 } },
			}),
			state("input_required", { inputRequests: { a: {}, b: {} } }),
			state("completed", { result: { done: true } }),
		]);
		const resolveInput = vi.fn(
			({ inputRequests }: { inputRequests: Record<string, unknown> }) =>
				Object.fromEntries(
					Object.keys(inputRequests).map((id) => [id, { action: "accept" }]),
				),
		);
		const outcome = await pollMcpTask({
			taskId: "t1",
			request: h.request,
			sleep: h.sleep,
			now: h.now,
			resolveInput,
		});
		expect(outcome).toMatchObject({
			status: "completed",
			result: { done: true },
		});
		expect(
			resolveInput.mock.calls.map(([input]) => input.inputRequests),
		).toEqual([{ a: { q: 1 } }, { b: { q: 2 } }]);
		expect(
			h.calls
				.filter((c) => c.method === "tasks/update")
				.map((c) => c.params.inputResponses),
		).toEqual([{ a: { action: "accept" } }, { b: { action: "accept" } }]);
		// Re-poll immediately after an answer; wait only when nothing is new.
		expect(h.sleeps).toEqual([500]);
	});
});
