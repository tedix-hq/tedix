import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	boundedStep,
	GatewayStepDeadlineError,
	requestPhaseTimings,
	withPreToolDeadline,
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

describe("pre-tool deadline", () => {
	const context = () => ({ waitUntil: vi.fn() }) as unknown as ExecutionContext;

	it("refuses a call still preparing at the deadline and keeps the call from starting its tool", async () => {
		vi.useFakeTimers();
		const ctx = context();
		const timings = requestPhaseTimings(ctx);
		let finish!: () => void;
		const stages = () =>
			new Promise<Response>((resolve) => {
				finish = () => resolve(new Response("tool ran"));
			});
		const outcome = withPreToolDeadline(
			ctx,
			stages,
			() => new Response("refused", { status: 503 }),
			100,
		);
		await vi.advanceTimersByTimeAsync(100);
		expect((await outcome).status).toBe(503);
		expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
		finish();
		expect(timings.reachTool()).toBe(false);
	});

	it("leaves a call whose tool started before the deadline alone", async () => {
		vi.useFakeTimers();
		const ctx = context();
		const timings = requestPhaseTimings(ctx);
		const refusal = vi.fn(() => new Response("refused", { status: 503 }));
		const outcome = withPreToolDeadline(
			ctx,
			async () => {
				expect(timings.reachTool()).toBe(true);
				await new Promise((resolve) => setTimeout(resolve, 500));
				return new Response("done");
			},
			refusal,
			100,
		);
		await vi.advanceTimersByTimeAsync(500);
		expect(await (await outcome).text()).toBe("done");
		expect(refusal).not.toHaveBeenCalled();
		expect(ctx.waitUntil).not.toHaveBeenCalled();
	});
});
