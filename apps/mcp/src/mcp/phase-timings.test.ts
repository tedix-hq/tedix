import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	boundedStep,
	GatewayStepDeadlineError,
	requestPhaseTimings,
} from "./phase-timings";

afterEach(() => vi.useRealTimers());

describe("gateway step timings", () => {
	it("stops waiting for a lookup after its deadline and names the step", async () => {
		vi.useFakeTimers();
		const context = { ctx: {} };
		const outcome = boundedStep(
			context,
			"record_policy_approval",
			() => new Promise<never>(() => {}),
			50,
		).catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(50);
		const error = await outcome;
		expect(error).toBeInstanceOf(GatewayStepDeadlineError);
		expect(requestPhaseTimings(context.ctx).slowReport()).toMatchObject({
			slowestStep: "record_policy_approval",
			stepMs: { record_policy_approval: 50 },
		});
	});

	it("keeps an answer that arrives before the deadline", async () => {
		await expect(
			boundedStep({ ctx: {} }, "transport_policy", async () => 7),
		).resolves.toBe(7);
	});
});
