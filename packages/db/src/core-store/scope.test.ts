import { afterEach, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "../client";
import { createCoreStore } from "./client";
import {
	BACKGROUND_CLOSE_LIMIT_MS,
	TRACKED_CLOSE_DELAY_MS,
	trackCoreStoreWork,
	withCoreStore,
} from "./scope";

vi.mock("./client", async (original) => ({
	...(await original<typeof import("./client")>()),
	createCoreStore: vi.fn(),
}));

afterEach(() => vi.useRealTimers());

it.each(["settled", "pending"] as const)(
	"closes the client without a leftover deadline when tracked work is %s",
	async (state) => {
		vi.useFakeTimers();
		const close = vi.fn().mockResolvedValue(undefined);
		vi.mocked(createCoreStore).mockResolvedValue({ db: {} as DbClient, close });
		const scheduled: Promise<unknown>[] = [];
		await withCoreStore(
			{ CORE_STORE: "postgres" },
			() =>
				trackCoreStoreWork(
					new Promise<void>((resolve) => {
						if (state === "settled") setTimeout(resolve, 100);
					}),
				),
			(promise) => scheduled.push(promise),
			TRACKED_CLOSE_DELAY_MS,
		);

		const expectedWait = state === "settled" ? 100 : BACKGROUND_CLOSE_LIMIT_MS;
		await vi.advanceTimersByTimeAsync(
			expectedWait + TRACKED_CLOSE_DELAY_MS - 1,
		);
		expect(close).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await Promise.all(scheduled);
		expect(close).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	},
);

it("keeps an inline scope's pool open until a tracked call-cost write settles", async () => {
	let closed = false;
	vi.mocked(createCoreStore).mockResolvedValue({
		db: {} as DbClient,
		close: async () => {
			closed = true;
		},
	});
	const inserted: string[] = [];
	// Like a workflow step whose model call outlives it, then writes tedi_call_costs.
	await withCoreStore({ CORE_STORE: "postgres" }, () => {
		trackCoreStoreWork(
			(async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				if (closed) throw new Error("Cannot use a pool after calling end");
				inserted.push("tedi_call_costs");
			})(),
		);
	});

	expect(inserted).toEqual(["tedi_call_costs"]);
	expect(closed).toBe(true);
});
