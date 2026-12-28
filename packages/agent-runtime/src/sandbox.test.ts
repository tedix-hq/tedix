import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { AgentBindingRegistry } from "./bindings";
import { LoaderAgentSandbox } from "./sandbox";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

const after = <T>(ms: number, value: T) =>
	new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

function sandboxWith(verify: () => Promise<void>, runMs = 0) {
	const run = vi.fn(() => after(runMs, { ok: true, value: "1", logs: [] }));
	const sandbox = new LoaderAgentSandbox(
		{ load: () => ({ getEntrypoint: <T>() => ({ verify, run }) as T }) },
		new AgentBindingRegistry(),
	);
	return {
		run,
		result: sandbox.run({ code: "return 1;", limits: { timeoutMs: 100 } }),
	};
}

it("times out when verification never settles", async () => {
	const { run, result } = sandboxWith(() => new Promise(() => {}));
	await vi.advanceTimersByTimeAsync(100);
	expect(await result).toMatchObject({
		ok: false,
		reason: "timeout",
		durationMs: 100,
	});
	expect(run).not.toHaveBeenCalled();
});

it("never runs the snippet when verification finishes after the timeout", async () => {
	const { run, result } = sandboxWith(() => after(150, undefined));
	await vi.advanceTimersByTimeAsync(100);
	expect(await result).toMatchObject({ ok: false, reason: "timeout" });
	await vi.advanceTimersByTimeAsync(100);
	expect(run).not.toHaveBeenCalled();
});

it("never runs the snippet when verification settles past the deadline before the timer fires", async () => {
	const { run, result } = sandboxWith(async () => {
		vi.setSystemTime(Date.now() + 150);
	});
	expect(await result).toMatchObject({ ok: false, reason: "timeout" });
	expect(run).not.toHaveBeenCalled();
});

it("leaves the run only the budget verification did not use", async () => {
	const slow = sandboxWith(() => after(70, undefined), 40);
	await vi.advanceTimersByTimeAsync(100);
	expect(slow.run).toHaveBeenCalledOnce();
	expect(await slow.result).toMatchObject({
		ok: false,
		reason: "timeout",
		durationMs: 100,
	});

	const fits = sandboxWith(() => after(70, undefined), 20);
	await vi.advanceTimersByTimeAsync(90);
	expect(await fits.result).toMatchObject({ ok: true, value: 1 });
});

it("reports a prompt verification failure as a load error and clears the timer", async () => {
	const { run, result } = sandboxWith(async () => {
		throw new TypeError("The snippet's default export must be a function");
	});
	expect(await result).toMatchObject({ ok: false, reason: "load" });
	expect(run).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});
