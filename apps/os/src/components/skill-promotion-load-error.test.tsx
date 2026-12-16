import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SkillPromotionCandidates } from "./skill-promotion-candidates";
import { SkillPromotionRequests } from "./skill-promotion-requests";

const api = vi.hoisted(() => ({ requests: vi.fn(), candidates: vi.fn() }));

vi.mock("@/lib/api", () => ({ osApi: { skills: { promote: vi.fn() } } }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { role: "owner" } },
	}),
}));
vi.mock("@/lib/use-tedi-names", () => ({ useTediNames: () => ({}) }));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: { skills: () => ["skills"] },
}));
vi.mock("@/lib/query-options/skills", () => ({
	skillPromotionRequestsQueryOptions: () => ({
		queryKey: ["skills", "requests"],
		queryFn: () => api.requests(),
	}),
	skillPromotionCandidatesQueryOptions: () => ({
		queryKey: ["skills", "candidates"],
		queryFn: () => api.candidates(),
	}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("shows a retryable error instead of hiding a review section that failed to load", async () => {
	api.requests.mockRejectedValueOnce(new Error("requests down"));
	api.candidates.mockRejectedValueOnce(new Error("candidates down"));
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SkillPromotionRequests />
					<SkillPromotionCandidates />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => {
			expect(container.textContent).toContain(
				"Review requests could not be read",
			);
			expect(container.textContent).toContain(
				"Skills ready to share could not be read",
			);
		});
		api.requests.mockResolvedValue({ data: [] });
		api.candidates.mockResolvedValue({
			entries: [
				{
					id: "s1",
					title: "Digest helper",
					lifecycleState: "active",
					successCount: 3,
					tediId: null,
				},
			],
		});
		const retries = [...container.querySelectorAll("button")].filter((b) =>
			/retry|try again/i.test(b.textContent ?? ""),
		);
		expect(retries).toHaveLength(2);
		await act(async () => {
			for (const button of retries) button.click();
		});
		await vi.waitFor(() => {
			expect(container.textContent).toContain("Digest helper");
			expect(container.textContent).toContain("Active");
		});
		expect(container.textContent).not.toContain("could not be read");
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});
