import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OfficeLeaderboard } from "./office-leaderboard";

const readLessons = vi.hoisted(() => vi.fn());

vi.mock("@/lib/query-options/work-operations", () => ({
	notebookLessonsQueryOptions: () => ({
		queryKey: ["lessons"],
		queryFn: readLessons,
	}),
	replyDraftLeaderboardQueryOptions: () => ({
		queryKey: ["leaderboard"],
		queryFn: async () => ({ tedis: [] }),
	}),
}));

vi.mock("@/lib/query-options/admin", () => ({
	userProfileQueryOptions: () => ({
		queryKey: ["profile"],
		queryFn: async () => ({ name: "Coach name" }),
	}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("shows zero lessons only after a successful read, including after Retry", async () => {
	const firstRead = Promise.withResolvers<never>();
	readLessons
		.mockReturnValueOnce(firstRead.promise)
		.mockResolvedValueOnce({ lessons: [] });
	const client = new QueryClient();
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OfficeLeaderboard />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => {
			expect(
				container.querySelector('[aria-label="Loading lessons"]')?.textContent,
			).toBe("—");
		});
		expect(container.textContent).not.toContain("0 lessons taught");

		await act(async () => firstRead.reject(new Error("Lessons read failed")));
		await vi.waitFor(() => {
			expect(container.querySelector('[role="alert"]')?.textContent).toBe(
				"Lessons could not be loaded",
			);
		});
		expect(container.textContent).not.toContain("0 lessons taught");
		const retry = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "Try again",
		);
		expect(retry).toBeDefined();
		await act(async () => retry?.click());
		await vi.waitFor(() => {
			expect(container.textContent).toContain("0 lessons taught");
			expect(container.querySelector('[role="alert"]')).toBeNull();
		});
		expect(readLessons).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
	}
});
