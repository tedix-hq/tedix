import { describe, expect, test, vi } from "vite-plus/test";

import {
	fetchWithTenantLoaderRecovery,
	TenantLoaderRecovery,
} from "./tenant-loader-recovery";

const baseKey = "tenant@v1";
const cloneError = new Error(
	"Unable to deserialize cloned data due to invalid or unsupported version.",
);

function failingIsolate(error: Error) {
	const recovery = new TenantLoaderRecovery();
	const keys: string[] = [];
	const onRetry = vi.fn();
	const load = (key: string) => ({
		async fetch() {
			keys.push(key);
			if (key === baseKey) throw error;
			return new Response("ok");
		},
	});
	const send = (init?: RequestInit) =>
		fetchWithTenantLoaderRecovery(
			new Request("https://tenant.example/", init),
			baseKey,
			recovery,
			load,
			onRetry,
		);
	return { recovery, keys, onRetry, send };
}

describe("tenant Worker Loader recovery", () => {
	test("replays a GET once and keeps the fresh identity after a late failure", async () => {
		const { recovery, keys, onRetry, send } = failingIsolate(cloneError);
		const old = recovery.snapshot(baseKey);

		expect(await (await send()).text()).toBe("ok");
		expect(keys).toHaveLength(2);
		const freshKey = keys[1];
		expect(freshKey).not.toBe(baseKey);

		recovery.retire(baseKey, old.generation);
		await send();
		expect(keys).toEqual([baseKey, freshKey, freshKey]);
		expect(onRetry).toHaveBeenCalledTimes(1);
	});

	test("a POST is not replayed, but the next request uses a fresh identity", async () => {
		const { keys, onRetry, send } = failingIsolate(cloneError);
		await expect(send({ method: "POST", body: "write" })).rejects.toBe(
			cloneError,
		);
		expect(keys).toEqual([baseKey]);

		expect(await (await send()).text()).toBe("ok");
		expect(keys).toHaveLength(2);
		expect(onRetry).not.toHaveBeenCalled();
	});

	test("unrelated errors neither retry nor retire the isolate", async () => {
		const error = new Error("tenant render failed");
		const { recovery, keys, onRetry, send } = failingIsolate(error);
		await expect(send()).rejects.toBe(error);
		expect(keys).toEqual([baseKey]);
		expect(recovery.snapshot(baseKey).key).toBe(baseKey);
		expect(onRetry).not.toHaveBeenCalled();
	});
});
