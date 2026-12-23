import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	readAggregateActivationEpoch,
	writeAggregateActivationEpoch,
} from "./aggregate-activation-epoch";

afterEach(() => {
	vi.useRealTimers();
});

function bucketWith(initial: string) {
	let marker = initial;
	const get = vi.fn(async () => ({
		size: marker.length,
		text: async () => marker,
	}));
	const put = async (_key: string, value: string) => {
		marker = value;
	};
	return {
		get,
		env: { AGGREGATE_CACHE: { get, put } } as unknown as CloudflareEnv,
	};
}

it("uses the new marker immediately after a purge", async () => {
	vi.useFakeTimers();
	const { env } = bucketWith("first");
	await readAggregateActivationEpoch(env);

	await writeAggregateActivationEpoch(env, "second");
	await expect(readAggregateActivationEpoch(env)).resolves.toEqual({
		value: "second",
		cacheable: true,
	});
});

it("continues with the last confirmed marker for one minute when a read is slow", async () => {
	vi.useFakeTimers();
	const { get, env } = bucketWith("first");
	const errors = vi.spyOn(console, "error");
	await readAggregateActivationEpoch(env);

	await vi.advanceTimersByTimeAsync(5_000);
	get.mockReturnValueOnce(new Promise(() => {}));
	const slow = readAggregateActivationEpoch(env);
	await vi.advanceTimersByTimeAsync(2_500);
	await expect(slow).resolves.toEqual({ value: "first", cacheable: true });
	expect(JSON.stringify(errors.mock.calls)).not.toContain(
		"step_budget.exceeded",
	);

	await vi.advanceTimersByTimeAsync(60_000);
	get.mockReturnValueOnce(new Promise(() => {}));
	const expired = readAggregateActivationEpoch(env);
	await vi.advanceTimersByTimeAsync(2_500);
	await expect(expired).resolves.toMatchObject({ cacheable: false });
	expect(JSON.stringify(errors.mock.calls)).toContain("step_budget.exceeded");
	expect(get).toHaveBeenCalledTimes(3);
});

it("does not wait on a read that another request started", async () => {
	vi.useFakeTimers();
	const { get, env } = bucketWith("first");
	// workerd rejects a promise whose request has ended; it must reach nobody else.
	get.mockReturnValueOnce(new Promise(() => {}));
	const abandoned = readAggregateActivationEpoch(env);

	await expect(readAggregateActivationEpoch(env)).resolves.toEqual({
		value: "first",
		cacheable: true,
	});
	await vi.advanceTimersByTimeAsync(2_500);
	await expect(abandoned).resolves.toMatchObject({ cacheable: false });
});

it("starts one background refresh per confirmed marker", async () => {
	vi.useFakeTimers();
	const { get, env } = bucketWith("first");
	const ctx = { waitUntil: vi.fn() };
	await readAggregateActivationEpoch(env, ctx);

	await vi.advanceTimersByTimeAsync(3_000);
	get.mockReturnValueOnce(new Promise(() => {}));
	await readAggregateActivationEpoch(env, ctx);
	await readAggregateActivationEpoch(env, ctx);
	expect(ctx.waitUntil).toHaveBeenCalledOnce();
});

it("never caches the generation of a failed read", async () => {
	vi.useFakeTimers();
	const { get, env } = bucketWith("first");
	get.mockReturnValueOnce(new Promise(() => {}));
	get.mockReturnValueOnce(new Promise(() => {}));

	const reads = Promise.all([
		readAggregateActivationEpoch(env),
		readAggregateActivationEpoch(env),
	]);
	await vi.advanceTimersByTimeAsync(2_500);
	const [a, b] = await reads;
	expect(a.cacheable || b.cacheable).toBe(false);
	expect(a.value).not.toBe(b.value);

	await expect(readAggregateActivationEpoch(env)).resolves.toEqual({
		value: "first",
		cacheable: true,
	});
});
