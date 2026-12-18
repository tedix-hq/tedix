import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { trackCoreStoreWork } from "../core-store/scope";
import {
	D1ReadTimeoutError,
	isTransientD1ReadError,
	withTransientD1ReadRetry,
} from "./d1-retry";

vi.mock("../core-store/scope", () => ({ trackCoreStoreWork: vi.fn() }));

describe("bounded D1 read recovery", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});
	it.each([
		"D1_ERROR: internal error",
		"D1_ERROR: reset because its code was updated",
		"D1_ERROR: D1 DB storage operation exceeded timeout",
		"D1_ERROR: query timed out",
		"D1_ERROR: storage caused object to be reset",
		"D1_ERROR: SQLITE_BUSY: database is locked",
		"D1_ERROR: database is locked",
		"D1_RESET: database reset",
	])("recovers identity reads after %s", async (message) => {
		const read = vi
			.fn()
			.mockRejectedValueOnce(
				new Error("identity query", { cause: new Error(message) }),
			)
			.mockResolvedValueOnce({ organizationId: "fictional-org" });
		await expect(
			withTransientD1ReadRetry("auth.user_tenant_context", read, {
				delayMs: 0,
				timeoutMs: 5000,
			}),
		).resolves.toEqual({ organizationId: "fictional-org" });
		expect(read).toHaveBeenCalledTimes(2);
	});
	it.each([
		"D1_ERROR: UNIQUE constraint failed: skill_run_artifacts.run_id, skill_run_artifacts.path",
		"D1_ERROR: no such table: skill_run_artifacts",
		"SQLITE_BUSY: database is locked",
		"request exceeded timeout",
	])(
		"does not classify permanent or non-D1 error as transient: %s",
		(message) => {
			const error = new Error("query failed", { cause: new Error(message) });
			expect(isTransientD1ReadError(error)).toBe(false);
		},
	);
	it("retries D1 overload once and keeps persistent overload bounded", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = new Error("query redacted", {
			cause: new Error(
				"D1_ERROR: D1 DB is overloaded. Please try again later.",
			),
		});
		expect(isTransientD1ReadError(error)).toBe(true);
		expect(isTransientD1ReadError(new Error("provider overloaded"))).toBe(
			false,
		);
		const read = vi
			.fn()
			.mockRejectedValueOnce(error)
			.mockResolvedValueOnce("fresh");
		expect(await withTransientD1ReadRetry("grant", read, { delayMs: 0 })).toBe(
			"fresh",
		);
		const persistent = vi.fn().mockRejectedValue(error);
		await expect(
			withTransientD1ReadRetry("grant", persistent, { delayMs: 0 }),
		).rejects.toBe(error);
		expect(persistent).toHaveBeenCalledTimes(2);
	});
	it("retries a completed transient failure once without logging SQL or secrets", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const read = vi
			.fn()
			.mockRejectedValueOnce(
				new Error("query secret", {
					cause: new Error("D1_ERROR: Network connection lost secret"),
				}),
			)
			.mockResolvedValueOnce("ok");
		expect(
			await withTransientD1ReadRetry("identity", read, {
				delayMs: 0,
				timeoutMs: 100,
			}),
		).toBe("ok");
		expect(read).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
	});
	it("bounds an unresolved read and never overlaps it with a retry", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => {});
		let finish!: (value: string) => void;
		const read = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					finish = resolve;
				}),
		);
		const result = withTransientD1ReadRetry("identity", read, {
			timeoutMs: 100,
		});
		const assertion = expect(result).rejects.toBeInstanceOf(D1ReadTimeoutError);
		await vi.advanceTimersByTimeAsync(100);
		await assertion;
		finish("late");
		await vi.runAllTimersAsync();
		expect(read).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("keeps the request's store open for a read cut at its timeout", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => {});
		const read = vi.fn(() => new Promise<string>(() => {}));
		const result = withTransientD1ReadRetry("identity", read, {
			timeoutMs: 100,
		});
		const assertion = expect(result).rejects.toBeInstanceOf(D1ReadTimeoutError);
		await vi.advanceTimersByTimeAsync(100);
		await assertion;
		expect(trackCoreStoreWork).toHaveBeenCalledTimes(1);
	});
	it("serves a caller's last known value instead of a timeout", async () => {
		vi.useFakeTimers();
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const read = vi.fn(() => new Promise<string>(() => {}));
		const served = withTransientD1ReadRetry("identity", read, {
			timeoutMs: 100,
			onTimeout: () => "last",
		});
		await vi.advanceTimersByTimeAsync(100);
		await expect(served).resolves.toBe("last");
		expect(JSON.stringify(error.mock.calls)).not.toContain("timed out");
		const missing = withTransientD1ReadRetry("identity", read, {
			timeoutMs: 100,
			onTimeout: () => undefined,
		});
		const assertion =
			expect(missing).rejects.toBeInstanceOf(D1ReadTimeoutError);
		await vi.advanceTimersByTimeAsync(100);
		await assertion;
	});
	it("starts another read beside one over its attempt budget and keeps both racing", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.mocked(trackCoreStoreWork).mockClear();
		const finishers: ((value: string) => void)[] = [];
		const read = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					finishers.push(resolve);
				}),
		);
		const options = { attempts: 3, timeoutMs: 500, attemptTimeoutMs: 200 };
		const fresh = withTransientD1ReadRetry("identity", read, options);
		await vi.advanceTimersByTimeAsync(200);
		expect(read).toHaveBeenCalledTimes(2);
		finishers[1]!("fresh");
		await expect(fresh).resolves.toBe("fresh");
		// The first read keeps running past the return: the scope waits for it.
		expect(trackCoreStoreWork).toHaveBeenCalledTimes(1);

		read.mockClear();
		finishers.length = 0;
		const late = withTransientD1ReadRetry("identity", read, options);
		await vi.advanceTimersByTimeAsync(450);
		expect(read).toHaveBeenCalledTimes(3);
		finishers[0]!("first");
		await expect(late).resolves.toBe("first");

		read.mockClear();
		const stalled = withTransientD1ReadRetry("identity", read, options);
		const assertion =
			expect(stalled).rejects.toBeInstanceOf(D1ReadTimeoutError);
		await vi.advanceTimersByTimeAsync(500);
		await assertion;
		expect(read).toHaveBeenCalledTimes(3);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("does not retry nontransient failures and handles cyclic causes", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const error = new Error("constraint failed");
		error.cause = error;
		expect(isTransientD1ReadError(error)).toBe(false);
		const read = vi.fn().mockRejectedValue(error);
		await expect(withTransientD1ReadRetry("identity", read)).rejects.toBe(
			error,
		);
		expect(read).toHaveBeenCalledTimes(1);
	});
	it("uses one deadline across attempts", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const read = vi
			.fn()
			.mockRejectedValueOnce(new Error("D1_ERROR: Network connection lost"))
			.mockImplementationOnce(() => new Promise(() => {}));
		const result = withTransientD1ReadRetry("identity", read, {
			timeoutMs: 100,
			delayMs: 20,
		});
		const assertion = expect(result).rejects.toBeInstanceOf(D1ReadTimeoutError);
		await vi.advanceTimersByTimeAsync(100);
		await assertion;
		expect(read).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});
});
