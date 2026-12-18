import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { subscribeDecisionSourceRefresh } from "./decision-source-refresh";

const refreshDecisionSources = vi.hoisted(() =>
	vi.fn(async () => ({ created: 0, superseded: 0 })),
);
vi.mock("@/lib/api", () => ({
	osApi: { workInteractions: { refreshDecisionSources } },
}));
vi.mock("@/lib/os-query-options", () => ({ osQuery: {} }));

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.restoreAllMocks();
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
