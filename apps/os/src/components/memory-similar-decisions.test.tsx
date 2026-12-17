import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { MemorySimilarDecisions } from "./memory-similar-decisions";

const { readSimilarDecisions } = vi.hoisted(() => ({
	readSimilarDecisions: vi.fn(),
}));

vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		memoryGraph: {
			graph: {
				similarDecisions: {
					queryOptions: () => ({
						queryKey: ["similarDecisions"],
						queryFn: readSimilarDecisions,
					}),
				},
			},
		},
	},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("explains an unavailable index next to Retry and clears the warning on recovery", async () => {
	readSimilarDecisions
		.mockResolvedValueOnce({ decisions: [], meta: { degraded: true } })
		.mockResolvedValueOnce({ decisions: [], meta: { degraded: false } });
	const client = new QueryClient();
	const container = document.createElement("div");
	const root = createRoot(container);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<MemorySimilarDecisions decisionId="decision-1" />
				</QueryClientProvider>,
			);
		});
		const alert = await vi.waitFor(() => {
			const alert = container.querySelector('[role="alert"]');
			expect(alert?.textContent).toContain(
				"The decision index is temporarily unavailable. Try again shortly.",
			);
			return alert;
		});
		const retry = alert?.querySelector("button");
		expect(retry?.textContent).toBe("Retry");
		expect(container.textContent).not.toContain("No similar decisions found.");

		await act(async () => retry?.click());
		await vi.waitFor(() => {
			expect(container.textContent).toContain("No similar decisions found.");
			expect(container.querySelector('[role="alert"]')).toBeNull();
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});
