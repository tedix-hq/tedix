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

	it("names the slow phase, not a zero-time step, when the handler took the time", async () => {
		vi.useFakeTimers();
		const ctx = {};
		const timings = requestPhaseTimings(ctx);
		await timings.step("secret_egress", async () => undefined);
		const handler = timings.measure(
			"handler",
			() => new Promise((resolve) => setTimeout(resolve, 4306)),
		);
		await vi.advanceTimersByTimeAsync(4306);
		await handler;
		const report = timings.slowReport();
		expect(report).not.toHaveProperty("slowestStep");
		expect(report).toMatchObject({
			slowestPhase: "handler",
			stepMs: { secret_egress: 0 },
			phaseMs: { handler: 4306 },
		});
	});
});

describe("pre-tool deadline", () => {
	const context = () => ({ waitUntil: vi.fn() }) as unknown as ExecutionContext;

	it("refuses before authentication if the body read already spent the deadline", async () => {
		vi.useFakeTimers();
		const startedAt = performance.now();
		vi.advanceTimersByTime(20);
		const ctx = context();
		const timings = requestPhaseTimings(ctx, startedAt);
		timings.mark("worker_setup_done");
		timings.mark("body_read_start");
		vi.advanceTimersByTime(100);
		timings.mark("body_read_done");
		const stages = vi.fn(async () => new Response("tool ran"));
		const refusal = vi.fn(() => new Response("refused", { status: 503 }));

		expect((await withPreToolDeadline(ctx, stages, refusal, 100)).status).toBe(
			503,
		);
		expect(stages).not.toHaveBeenCalled();
		expect(refusal).toHaveBeenCalledWith({
			beforeToolMs: 120,
			slowestStep: "body_read_done",
			slowestStepMs: 100,
			markAtWorkerSetupDoneMs: 20,
			markAtBodyReadStartMs: 20,
			markAtBodyReadDoneMs: 120,
		});
	});

	it("refuses a call still preparing at the deadline and keeps the call from starting its tool", async () => {
		vi.useFakeTimers();
		const ctx = context();
		const timings = requestPhaseTimings(ctx);
		let finish!: () => void;
		const stages = () =>
			new Promise<Response>((resolve) => {
				finish = () => resolve(new Response("tool ran"));
			});
		const refusal = vi.fn(() => new Response("refused", { status: 503 }));
		const outcome = withPreToolDeadline(ctx, stages, refusal, 100);
		await vi.advanceTimersByTimeAsync(10);
		timings.mark("auth_grant");
		await vi.advanceTimersByTimeAsync(60);
		timings.mark("catalog_prepared");
		await vi.advanceTimersByTimeAsync(30);
		expect((await outcome).status).toBe(503);
		expect(refusal).toHaveBeenCalledWith({
			beforeToolMs: 100,
			slowestStep: "catalog_prepared",
			slowestStepMs: 60,
			markAtAuthGrantMs: 10,
			markAtCatalogPreparedMs: 70,
		});
		expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
		finish();
		expect(timings.reachTool()).toBe(false);
	});

	it("waits longer once a cold catalog load asks for more time, then still refuses", async () => {
		vi.useFakeTimers();
		const ctx = context();
		const timings = requestPhaseTimings(ctx);
		const refusal = vi.fn(() => new Response("refused", { status: 503 }));
		const outcome = withPreToolDeadline(
			ctx,
			() => new Promise<Response>(() => {}),
			refusal,
			100,
		);
		await vi.advanceTimersByTimeAsync(50);
		timings.extendDeadline(300);
		await vi.advanceTimersByTimeAsync(100);
		expect(refusal).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(150);
		expect((await outcome).status).toBe(503);
		expect(refusal).toHaveBeenCalledTimes(1);
	});

	it("names the stage still running at the deadline when it took longest", () => {
		vi.useFakeTimers();
		const timings = requestPhaseTimings({});
		timings.mark("auth_done");
		vi.advanceTimersByTime(4000);
		expect(timings.deadlineReport()).toMatchObject({
			slowestStep: "after_auth_done",
			slowestStepMs: 4000,
		});
	});

	it("tells a stage how long it may wait before the deadline refuses the call", async () => {
		vi.useFakeTimers();
		const ctx = context();
		const timings = requestPhaseTimings(ctx);
		expect(timings.preToolBudgetMs()).toBeUndefined();
		void withPreToolDeadline(
			ctx,
			() => new Promise<Response>(() => {}),
			() => {
				return new Response("refused", { status: 503 });
			},
			1000,
		);
		await vi.advanceTimersByTimeAsync(300);
		expect(timings.preToolBudgetMs(250)).toBe(450);
		timings.extendDeadline(2000);
		expect(timings.preToolBudgetMs(250)).toBe(1450);
		timings.reachTool();
		expect(timings.preToolBudgetMs(250)).toBeUndefined();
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
