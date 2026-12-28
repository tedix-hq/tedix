import { onTestFinished, vi } from "vite-plus/test";

/**
 * Vitest's fake timers do not cover `AbortSignal.timeout`, so a test that
 * advances them still waits out the real limit. This runs the test on fake
 * timers and puts the signal on the same clock. Advance by the full limit to
 * fire it.
 */
export function useFakeAbortTimeouts() {
	vi.useFakeTimers();
	const timeout = vi
		.spyOn(AbortSignal, "timeout")
		.mockImplementation((milliseconds) => {
			const controller = new AbortController();
			setTimeout(
				() =>
					controller.abort(
						new DOMException("The operation timed out.", "TimeoutError"),
					),
				milliseconds,
			);
			return controller.signal;
		});
	onTestFinished(() => {
		timeout.mockRestore();
		vi.useRealTimers();
	});
}
