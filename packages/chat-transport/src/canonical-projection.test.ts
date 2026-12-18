import { expect, it, vi } from "vite-plus/test";
import { createCanonicalProjectionWatcher } from "./canonical-projection";

it("retries a rejected subscription on the next start", async () => {
	const error = new Error("subscription unavailable");
	const subscribe = vi
		.fn<() => Promise<void>>()
		.mockRejectedValueOnce(error)
		.mockResolvedValue(undefined);
	const deliver = vi.fn();
	const watcher = createCanonicalProjectionWatcher({
		subscribe,
		read: async () => "snapshot",
		revision: (value) => value,
		isActive: () => false,
		deliver,
	});

	await expect(watcher.start()).rejects.toBe(error);
	expect(deliver).not.toHaveBeenCalled();

	await Promise.all([watcher.start(), watcher.start()]);
	expect(subscribe).toHaveBeenCalledTimes(2);
	expect(deliver).toHaveBeenCalledExactlyOnceWith("snapshot", "initial");
});
