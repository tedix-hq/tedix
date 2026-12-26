import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { subscribeDecisionSourceRefresh } from "./decision-source-refresh";

const refreshDecisionSources = vi.hoisted(() =>
	vi.fn(async () => ({ created: 0, superseded: 0 })),
);
const live = vi.hoisted(() => ({ notice: (_notice: string) => {} }));
vi.mock("@/lib/live-changes", () => ({
	subscribeLiveChanges: (listener: { onNotice: (notice: string) => void }) => {
		live.notice = listener.onNotice;
		return () => {};
	},
}));
vi.mock("@/lib/api", () => ({
	OS_USES_FIXTURES: false,
	osApi: { workInteractions: { refreshDecisionSources } },
}));
vi.mock("@/lib/os-query-options", () => ({ osQuery: {} }));

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.restoreAllMocks();
	refreshDecisionSources.mockClear();
});

it("stays quiet while idle and refreshes once after a burst of changes", async () => {
	vi.useFakeTimers();
	vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	const unsubscribe = subscribeDecisionSourceRefresh(new QueryClient());
	live.notice("connected");
	await vi.advanceTimersByTimeAsync(600_000);
	expect(refreshDecisionSources).toHaveBeenCalledTimes(1);

	live.notice("changed");
	live.notice("changed");
	await vi.advanceTimersByTimeAsync(0);
	expect(refreshDecisionSources).toHaveBeenCalledTimes(2);
	// A change inside the gap is not lost; it waits for the gap to end.
	live.notice("changed");
	await vi.advanceTimersByTimeAsync(600_000);
	expect(refreshDecisionSources).toHaveBeenCalledTimes(3);
	unsubscribe();
});

it("refreshes once on return to a stale tab while a subscriber remains", async () => {
	vi.useFakeTimers();
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	const changeVisibility = (isHidden: boolean) => {
		hidden.mockReturnValue(isHidden);
		document.dispatchEvent(new Event("visibilitychange"));
	};
	const client = new QueryClient();
	const unsubscribeFirst = subscribeDecisionSourceRefresh(client);
	const unsubscribeLast = subscribeDecisionSourceRefresh(client);
	await vi.advanceTimersByTimeAsync(0);
	expect(refreshDecisionSources).toHaveBeenCalledTimes(1);

	changeVisibility(true);
	changeVisibility(false);
	expect(refreshDecisionSources).toHaveBeenCalledTimes(1);

	unsubscribeFirst();
	changeVisibility(true);
	await vi.advanceTimersByTimeAsync(121_000);
	expect(refreshDecisionSources).toHaveBeenCalledTimes(1);

	changeVisibility(false);
	expect(refreshDecisionSources).toHaveBeenCalledTimes(2);
	changeVisibility(false);
	expect(refreshDecisionSources).toHaveBeenCalledTimes(2);

	unsubscribeLast();
	changeVisibility(true);
	await vi.advanceTimersByTimeAsync(121_000);
	changeVisibility(false);
	expect(refreshDecisionSources).toHaveBeenCalledTimes(2);
});
