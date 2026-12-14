import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ProviderAuditPanel } from "./provider-audit-panel";

const { audit } = vi.hoisted(() => ({ audit: vi.fn() }));
vi.mock("@/lib/query-options/connections", () => ({
	providerAuditMutationOptions: () => ({ mutationFn: audit }),
}));

it("shows a readable provider audit failure and retries the read", async () => {
	audit
		.mockRejectedValueOnce(new Error("Malformed Orpc Error Response"))
		.mockResolvedValueOnce({ issues: [], summary: { total: 3 } });
	const container = document.createElement("div");
	const root = createRoot(container);
	const client = new QueryClient();
	const button = (label: string) =>
		[...container.querySelectorAll("button")].find(
			(element) => element.textContent?.trim() === label,
		);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ProviderAuditPanel />
				</QueryClientProvider>,
			),
		);
		await act(async () => button("Run audit")!.click());
		await vi.waitFor(() => {
			const alert = container.querySelector('[role="alert"]');
			expect(alert?.textContent).toContain(
				"Provider settings could not be checked",
			);
			expect(alert?.textContent).not.toContain("Malformed Orpc Error Response");
		});
		await act(async () => button("Retry")!.click());
		await vi.waitFor(() =>
			expect(container.textContent).toContain("Checked 3 providers."),
		);
		expect(audit).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});
