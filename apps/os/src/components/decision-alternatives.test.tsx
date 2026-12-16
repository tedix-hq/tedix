import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { DecisionAlternatives } from "./decision-alternatives";

const getInstrumentation = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: { learningFeedback: { getInstrumentation } },
}));

it("keeps Try again visible and disabled during the retry, then shows the alternatives", async () => {
	const response = {
		exposures: [
			{
				context: {
					candidates: [
						{ cardId: "chosen", reason: "shown", score: null },
						{ cardId: "alternative", reason: "ranked_lower", score: null },
					],
				},
			},
		],
	};
	const retry = Promise.withResolvers<typeof response>();
	getInstrumentation
		.mockRejectedValueOnce(new Error("Request failed"))
		.mockReturnValueOnce(retry.promise);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const button = () => host.querySelector("button");
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<DecisionAlternatives cardId="chosen" />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => {
			expect(host.textContent).toContain("Alternatives could not be loaded.");
			expect(button()?.textContent).toBe("Try again");
			expect(button()?.disabled).toBe(false);
		});

		await act(async () => button()!.click());
		await vi.waitFor(() => expect(button()?.disabled).toBe(true));
		expect(getInstrumentation).toHaveBeenCalledTimes(2);
		expect(getInstrumentation.mock.calls.map(([input]) => input)).toEqual([
			{ cardId: "chosen", limit: 1 },
			{ cardId: "chosen", limit: 1 },
		]);

		await act(async () => retry.resolve(response));
		await vi.waitFor(() => {
			expect(button()).toBeNull();
			expect(host.textContent).toContain("Chosen over:");
			expect(host.querySelector("li")?.textContent).toBe(
				"alternative · Ranked lower",
			);
		});
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});
