import { describe, expect, it, vi } from "vite-plus/test";
import { runStatelessCodeMode } from "./run-stateless-code";

describe("runStatelessCodeMode", () => {
	it("times out a pending direct call without dispatching twice", async () => {
		vi.useFakeTimers();
		const execute = vi.fn();
		let release!: (value: unknown) => void;
		const slow = vi.fn(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		try {
			const pending = runStatelessCodeMode({
				code: "async () => scope.slow()",
				executor: { execute } as never,
				timeoutMs: 1000,
				providers: [{ name: "scope", fns: { slow } }],
			});
			await vi.advanceTimersByTimeAsync(1000);
			expect((await pending).error).toBe("Execution timed out");
			expect(slow).toHaveBeenCalledOnce();
			expect(execute).not.toHaveBeenCalled();
		} finally {
			release(undefined);
			vi.useRealTimers();
		}
	});
});
