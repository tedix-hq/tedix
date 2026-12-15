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
	const put = vi.fn(async (_key: string, value: string) => {
		marker = value;
	});
	return {
		get,
		env: { AGGREGATE_CACHE: { get, put } } as unknown as CloudflareEnv,
	};
}

it("shares one marker read per isolate and rereads after a purge", async () => {
	vi.useFakeTimers();
	const { get, env } = bucketWith("first");

	await expect(
		Promise.all([
			readAggregateActivationEpoch(env),
			readAggregateActivationEpoch(env),
		]),
	).resolves.toEqual([
		{ value: "first", cacheable: true },
		{ value: "first", cacheable: true },
	]);
	expect(get).toHaveBeenCalledOnce();

	await writeAggregateActivationEpoch(env, "second");
	await expect(readAggregateActivationEpoch(env)).resolves.toEqual({
		value: "second",
		cacheable: true,
	});
	expect(get).toHaveBeenCalledTimes(2);

	await vi.advanceTimersByTimeAsync(5_000);
	await readAggregateActivationEpoch(env);
	expect(get).toHaveBeenCalledTimes(3);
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

it("never caches or shares the generation of a failed read", async () => {
	vi.useFakeTimers();
	const { get, env } = bucketWith("first");
	get.mockReturnValueOnce(new Promise(() => {}));

	const reads = Promise.all([
		readAggregateActivationEpoch(env),
		readAggregateActivationEpoch(env),
	]);
	await vi.advanceTimersByTimeAsync(2_500);
	const [a, b] = await reads;
	expect(a.cacheable || b.cacheable).toBe(false);
	expect(a.value).not.toBe(b.value);
	expect(get).toHaveBeenCalledOnce();

	await expect(readAggregateActivationEpoch(env)).resolves.toEqual({
		value: "first",
		cacheable: true,
	});
});
