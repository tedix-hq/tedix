import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { WorkStartCards, type WorkStartRow } from "./work-start-approval-cards";

vi.mock("@/lib/api", () => ({
	osApi: { workApprovals: { decide: vi.fn() } },
}));

it("keeps pending decisions and errors on their own Work start cards", async () => {
	const first = Promise.withResolvers<never>();
	const second = Promise.withResolvers<never>();
	vi.mocked(osApi.workApprovals.decide)
		.mockReturnValueOnce(second.promise)
		.mockReturnValueOnce(first.promise);
	const rows = ["first", "second"].map(
		(id) =>
			({
				proposal: {
					id,
					version: 1,
					workItemId: `work-${id}`,
					expiresAt: "2026-12-31T00:00:00.000Z",
					requestRationale: `Request for ${id}`,
				},
				workItem: null,
			}) as unknown as WorkStartRow,
	);
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkStartCards rows={rows} />
				</QueryClientProvider>,
			);
		});
		const [firstCard, secondCard] = host.querySelectorAll(
			"[data-approval-card]",
		);
		const [firstApprove, firstReject] = firstCard!.querySelectorAll("button");
		const [secondApprove, secondReject] =
			secondCard!.querySelectorAll("button");

		await act(async () => secondApprove!.click());
		await vi.waitFor(() => expect(secondApprove!.disabled).toBe(true));
		expect(secondReject!.disabled).toBe(true);
		expect(firstApprove!.disabled).toBe(false);
		expect(firstReject!.disabled).toBe(false);

		await act(async () => firstReject!.click());
		await vi.waitFor(() => expect(firstReject!.disabled).toBe(true));
		expect(secondApprove!.disabled).toBe(true);

		await act(async () => second.reject(new Error("Second proposal changed.")));
		await vi.waitFor(() =>
			expect(secondCard!.textContent).toContain("Second proposal changed."),
		);
		expect(firstCard!.textContent).not.toContain("Second proposal changed.");
		expect(secondApprove!.disabled).toBe(false);
		expect(firstReject!.disabled).toBe(true);

		await act(async () => first.reject(new Error("First proposal changed.")));
		await vi.waitFor(() =>
			expect(firstCard!.textContent).toContain("First proposal changed."),
		);
		expect(secondCard!.textContent).toContain("Second proposal changed.");
		expect(firstApprove!.disabled).toBe(false);
		expect(firstReject!.disabled).toBe(false);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});
