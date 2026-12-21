import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	clearExternalAgentSessionCacheForTest,
	EXTERNAL_AGENT_SESSION_MAX_AGE_MS,
	EXTERNAL_AGENT_SESSION_REVALIDATE_MS,
	readExternalAgentSessionAuth,
} from "./external-agent-session-cache";

const background: Promise<unknown>[] = [];
const waitUntil = (promise: Promise<unknown>) => void background.push(promise);
const settleBackground = () => Promise.all(background.splice(0));

describe("readExternalAgentSessionAuth", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		clearExternalAgentSessionCacheForTest();
	});
	afterEach(() => vi.useRealTimers());

	it("waits live only without a checked session, serves one at once, and refuses it after a background check finds it revoked", async () => {
		const load = vi.fn().mockResolvedValueOnce({ session: "s1" });
		const onLive = vi.fn();
		await expect(
			Promise.all([
				readExternalAgentSessionAuth("k", load, waitUntil, onLive),
				readExternalAgentSessionAuth("k", load, waitUntil, onLive),
			]),
		).resolves.toEqual([{ session: "s1" }, { session: "s1" }]);
		expect(load).toHaveBeenCalledTimes(1);
		expect(onLive).toHaveBeenCalledTimes(2);

		vi.advanceTimersByTime(EXTERNAL_AGENT_SESSION_REVALIDATE_MS);
		load.mockRejectedValueOnce(
			Object.assign(new Error("not found"), { status: 404 }),
		);
		await expect(
			readExternalAgentSessionAuth("k", load, waitUntil, onLive),
		).resolves.toEqual({ session: "s1" });
		expect(onLive).toHaveBeenCalledTimes(2);
		await settleBackground();
		expect(load).toHaveBeenCalledTimes(2);

		load.mockRejectedValueOnce(
			Object.assign(new Error("not found"), { status: 404 }),
		);
		await expect(
			readExternalAgentSessionAuth("k", load, waitUntil),
		).rejects.toThrow("not found");
		expect(
			await readExternalAgentSessionAuth(
				"other",
				async () => "other",
				waitUntil,
			),
		).toBe("other");
	});

	it("keeps a checked session through an unavailable API only up to its maximum age", async () => {
		const load = vi.fn().mockResolvedValueOnce("ok");
		await readExternalAgentSessionAuth("k", load, waitUntil);

		vi.advanceTimersByTime(EXTERNAL_AGENT_SESSION_REVALIDATE_MS);
		load.mockRejectedValueOnce(
			Object.assign(new Error("busy"), { status: 503 }),
		);
		await expect(
			readExternalAgentSessionAuth("k", load, waitUntil),
		).resolves.toBe("ok");
		await settleBackground().catch(() => {});

		vi.advanceTimersByTime(EXTERNAL_AGENT_SESSION_MAX_AGE_MS);
		load.mockRejectedValueOnce(
			Object.assign(new Error("busy"), { status: 503 }),
		);
		await expect(
			readExternalAgentSessionAuth("k", load, waitUntil),
		).rejects.toThrow("busy");
	});

	it("answers a new isolate from the colo's last check, rechecks it, and drops it once refused", async () => {
		const stored = new Map<string, { value: unknown; validatedAt: number }>();
		const shared = {
			read: async (key: string) => stored.get(key) ?? null,
			write: async (
				key: string,
				checked: { value: unknown; validatedAt: number },
			) => void stored.set(key, checked),
			remove: async (key: string) => void stored.delete(key),
		};
		const load = vi.fn().mockResolvedValueOnce("ok");
		await readExternalAgentSessionAuth("k", load, waitUntil, undefined, shared);
		await settleBackground();
		expect(stored.get("k")?.value).toBe("ok");

		clearExternalAgentSessionCacheForTest();
		vi.advanceTimersByTime(EXTERNAL_AGENT_SESSION_REVALIDATE_MS);
		load.mockRejectedValueOnce(
			Object.assign(new Error("not found"), { status: 404 }),
		);
		await expect(
			readExternalAgentSessionAuth("k", load, waitUntil, undefined, shared),
		).resolves.toBe("ok");
		await settleBackground();
		expect(load).toHaveBeenCalledTimes(2);
		expect(stored.has("k")).toBe(false);

		clearExternalAgentSessionCacheForTest();
		load.mockRejectedValueOnce(
			Object.assign(new Error("not found"), { status: 404 }),
		);
		await expect(
			readExternalAgentSessionAuth("k", load, waitUntil, undefined, shared),
		).rejects.toThrow("not found");
	});
});
