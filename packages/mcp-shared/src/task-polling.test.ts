import { expect, it, vi } from "vite-plus/test";
import { pollMcpTask } from "./task-polling";

it("pollMcpTask answers only newly observed requests across rounds, then completes", async () => {
	const states = [
		{ status: "input_required", inputRequests: { a: { q: 1 } } },
		{ status: "input_required", inputRequests: { a: { q: 1 }, b: { q: 2 } } },
		{ status: "input_required", inputRequests: { a: {}, b: {} } },
		{ status: "completed", result: { done: true } },
	];
	const updates: unknown[] = [];
	const waitedAfterRound: number[] = [];
	let round = 0;
	const resolveInput = vi.fn(
		({ inputRequests }: { inputRequests: Record<string, unknown> }) =>
			Object.fromEntries(
				Object.keys(inputRequests).map((id) => [id, { action: "accept" }]),
			),
	);
	const outcome = await pollMcpTask({
		taskId: "t1",
		request: async (method, params) => {
			if (method === "tasks/get") return states[round++];
			if (method !== "tasks/update") throw new Error(`Unexpected ${method}`);
			updates.push(params.inputResponses);
			return { resultType: "complete" };
		},
		sleep: async (ms: number) => {
			expect(ms).toBeGreaterThan(0);
			waitedAfterRound.push(round);
		},
		resolveInput,
	});
	expect(resolveInput.mock.calls.map(([input]) => input.inputRequests)).toEqual(
		[{ a: { q: 1 } }, { b: { q: 2 } }],
	);
	expect(updates).toEqual([
		{ a: { action: "accept" } },
		{ b: { action: "accept" } },
	]);
	// Only the third round has no new input and needs to wait.
	expect(waitedAfterRound).toEqual([3]);
	expect(outcome).toMatchObject({
		status: "completed",
		result: { done: true },
	});
});
