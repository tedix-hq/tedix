import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SkillTypicalRun } from "./skill-typical-run";

const fetchEstimate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		flywheelHealth: {
			getReferenceClassEstimate: {
				queryOptions: ({ input }: { input: unknown }) => ({
					queryKey: ["reference-class-estimate", input],
					queryFn: fetchEstimate,
				}),
			},
		},
	},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it.each([
	{
		estimate: {
			verdict: "reference_class",
			episodeCount: 4,
			durationMs: { median: 1200, p80: 2000 },
			successRate: 0.75,
		},
		expectedText: "Typical time",
	},
	{
		estimate: { verdict: "insufficient_data", episodeCount: 1 },
		expectedText: "Not enough finished episodes yet",
	},
])(
	"replaces a failed estimate with $expectedText after retry",
	async ({ estimate, expectedText }) => {
		fetchEstimate.mockReset();
		fetchEstimate
			.mockRejectedValueOnce(new Error("Estimate unavailable"))
			.mockResolvedValueOnce(estimate);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		const skill = { tediId: "tedi-1", slug: "digest" } as SkillEntry;
		const findRetry = () =>
			[...container.querySelectorAll("button")].find(
				(button) => button.textContent === "Try again",
			);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<SkillTypicalRun skill={skill} />
					</QueryClientProvider>,
				);
			});
			await vi.waitFor(() => {
				expect(
					container.querySelector('[role="alert"]')?.textContent,
				).toContain("Could not read the estimate.");
				expect(findRetry()).toBeDefined();
			});
			await act(async () => findRetry()?.click());
			await vi.waitFor(() => {
				expect(container.textContent).toContain(expectedText);
				expect(container.querySelector('[role="alert"]')).toBeNull();
				expect(findRetry()).toBeUndefined();
			});
			expect(fetchEstimate).toHaveBeenCalledTimes(2);
		} finally {
			await act(async () => root.unmount());
			client.clear();
			container.remove();
		}
	},
);

it("shows metric-shaped skeletons while the estimate is pending", async () => {
	fetchEstimate.mockReset();
	fetchEstimate.mockReturnValue(new Promise(() => {}));
	const client = new QueryClient();
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SkillTypicalRun
						skill={{ tediId: "tedi-1", slug: "digest" } as SkillEntry}
					/>
				</QueryClientProvider>,
			);
		});
		expect(container.textContent).not.toContain("Reading past episodes");
		expect(
			container.querySelectorAll('[data-slot="metric-item"]'),
		).toHaveLength(3);
		expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(
			6,
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});
