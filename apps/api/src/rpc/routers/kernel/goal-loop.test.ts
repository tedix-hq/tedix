import { workersAiKeyExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	type GoalLoopPorts,
	type GoalLoopSettledTurn,
	judgeGoalCondition,
	runGoalLoop,
} from "./goal-loop";

const goal = {
	content: "Fix the flaky test",
	condition: "the flaky test is fixed",
};

function pricing(costUsd: number) {
	return {
		knownSubtotalUsd: costUsd,
		attemptCount: 1,
		pricedAttemptCount: 1,
		costCompleteness: "complete" as const,
		reason: null,
		executionId: "receipt",
		rateVersionId: "rate",
	};
}

function settled({
	runId = "maker-1",
	answer = "The failure is still intermittent.",
	costUsd = 0.01,
} = {}): GoalLoopSettledTurn {
	return {
		runId,
		status: "completed",
		routeKind: "answer_in_home",
		costUsd,
		pricing: pricing(costUsd),
		answer,
	};
}

describe("runGoalLoop", () => {
	it.each([
		{ maxTurns: 0, cap: 1, stop: "max_turns", turns: 1 },
		{ maxTurns: 999, cap: 8, stop: "stall", turns: 3 },
	])(
		"clamps maxTurns=$maxTurns and stops on $stop",
		async ({ maxTurns, cap, stop, turns }) => {
			const result = await runGoalLoop(
				{ ...goal, maxTurns },
				{ runTurn: async () => settled() },
			);

			expect(result.goal).toMatchObject({ maxTurns: cap, budgetUsd: 0.1 });
			expect(result).toMatchObject({ stop, turns });
		},
	);

	it("rejects an invalid deterministic condition before running a turn", async () => {
		const condition = "steps (with owners";
		const runTurn = vi.fn(async () => settled());

		await expect(
			runGoalLoop({ ...goal, condition }, { runTurn }),
		).rejects.toThrow(
			`Invalid deterministic goal condition regex: "${condition}"`,
		);
		expect(runTurn).not.toHaveBeenCalled();
	});

	it("rejects a restated goal and stops when cumulative maker and judge spend exceed budget", async () => {
		const condition = "steps (with owners";
		const maker = settled({
			answer: `I will list the ${condition}.`,
		});
		const runTurn = vi
			.fn<GoalLoopPorts["runTurn"]>()
			.mockResolvedValueOnce(maker)
			.mockResolvedValueOnce(
				settled({
					runId: "maker-2",
					answer: maker.answer,
					costUsd: 0.02,
				}),
			);
		const judge = vi
			.fn<NonNullable<GoalLoopPorts["judge"]>>()
			.mockResolvedValue({
				done: false,
				runId: "judge-1",
				costUsd: 0.005,
				pricing: pricing(0.005),
			});

		const result = await runGoalLoop(
			{ ...goal, condition, evaluator: "adversarial", budgetUsd: 0.035 },
			{ runTurn, judge },
		);

		expect(judge.mock.calls).toEqual([
			[{ condition, answer: maker.answer }],
			[{ condition, answer: maker.answer }],
		]);
		expect(result).toMatchObject({
			stop: "budget_exceeded",
			totalCostUsd: 0.04,
			evidence: [
				{ runId: "maker-1", judgeRunId: "judge-1", spentUsd: 0.015 },
				{ runId: "maker-2", spentUsd: 0.04 },
			],
		});
	});

	it("accepts a judge's approval when the answer does not match the condition text", async () => {
		const result = await runGoalLoop(
			{ ...goal, evaluator: "adversarial" },
			{
				runTurn: async () =>
					settled({ answer: "The test passed 100 consecutive runs." }),
				judge: async () => ({
					done: true,
					runId: "judge-1",
					costUsd: 0.005,
					pricing: pricing(0.005),
				}),
			},
		);

		expect(result).toMatchObject({
			met: true,
			stop: "condition_met",
			turns: 1,
		});
	});

	it("waits for a nonempty objective with no outstanding work, even if the ID preview is empty", async () => {
		const objectiveId = "obj-1";
		const checkWorkItems = vi
			.fn<NonNullable<GoalLoopPorts["checkWorkItems"]>>()
			.mockResolvedValueOnce({
				total: 0,
				doneCount: 0,
				outstandingCount: 0,
				outstandingIds: [],
			})
			.mockResolvedValueOnce({
				total: 700,
				doneCount: 500,
				outstandingCount: 200,
				outstandingIds: [],
			})
			.mockResolvedValueOnce({
				total: 700,
				doneCount: 700,
				outstandingCount: 0,
				outstandingIds: [],
			});

		const result = await runGoalLoop(
			{
				...goal,
				condition: "steps (with owners",
				evaluator: "work_items",
				objectiveId,
			},
			{ runTurn: async () => settled(), checkWorkItems },
		);

		expect(checkWorkItems.mock.calls).toEqual([
			[objectiveId],
			[objectiveId],
			[objectiveId],
		]);
		expect(result).toMatchObject({ met: true, stop: "condition_met" });
		expect(result.evidence[1]?.workItems?.outstandingCount).toBe(200);
	});
});

describe("judgeGoalCondition", () => {
	type Judge = NonNullable<Parameters<typeof judgeGoalCondition>[0]["judge"]>;
	const attempt = {
		executionId: "jev-execution-test",
		identity: workersAiKeyExecutionIdentity({
			account: "testaccount",
			model: "@cf/test/model",
		}),
		occurredAt: "2026-01-01T00:00:00Z",
	};

	async function assess(judge: Judge) {
		const price = vi
			.fn()
			.mockResolvedValue({ costUsd: 0.002, pricing: pricing(0.002) });
		const result = await judgeGoalCondition({
			condition: goal.condition,
			answer: "The test passed 100 consecutive runs.",
			db: {} as never,
			env: {} as never,
			context: { organizationId: "org-test" },
			judge,
			price,
		});
		return { result, price };
	}

	it("fails closed without a price when Jev returns before admission", async () => {
		const { result, price } = await assess(async () => null);

		expect(result).toMatchObject({ done: false, costUsd: null, pricing: null });
		expect(price).not.toHaveBeenCalled();
	});

	it("fails closed but prices the captured attempt when Jev throws after admission", async () => {
		const { result, price } = await assess(async ({ onExecutionAttempts }) => {
			onExecutionAttempts?.([attempt]);
			throw new Error("provider unavailable");
		});

		expect(price).toHaveBeenCalledWith(expect.anything(), {
			attempts: [attempt],
		});
		expect(result).toMatchObject({ done: false, costUsd: 0.002 });
	});

	it("returns the verdict and price from an admitted Jev response", async () => {
		const { result } = await assess(async ({ onExecutionAttempts }) => {
			onExecutionAttempts?.([attempt]);
			return {
				model: attempt.identity.requestModel,
				answers: { met: { type: "noul", noul: 0.9 } },
				usage: { input_tokens: 10, output_tokens: 2 },
			} as NonNullable<Awaited<ReturnType<Judge>>>;
		});

		expect(result).toMatchObject({
			done: true,
			pricing: { costCompleteness: "complete", knownSubtotalUsd: 0.002 },
		});
	});
});
