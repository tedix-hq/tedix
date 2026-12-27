import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AgentValidationReliabilityApp } from "./agent-validation-reliability-app";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ slo: vi.fn() }));

vi.mock("@/lib/api", () => ({
	osApi: { analytics: { getExternalAgentValidationSlo: mocks.slo } },
}));

vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: {
			organization: { id: "org-1" },
			authority: { permissions: ["analytics:read"] },
		},
	}),
}));

it("offers Retry for a failed request and keeps plain text for query_unavailable", async () => {
	mocks.slo
		.mockRejectedValueOnce(new Error("network down"))
		.mockResolvedValueOnce({ status: "query_unavailable" });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const settle = () => act(() => new Promise((resolve) => setTimeout(resolve)));
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<AgentValidationReliabilityApp organizationId="org-1" />
				</QueryClientProvider>,
			);
		});
		await settle();
		expect(host.textContent).toContain("couldn't be loaded");
		expect(host.textContent).not.toContain("temporarily unavailable");
		const retry = Array.from(host.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Try again"),
		);
		expect(retry).toBeDefined();

		await act(async () => retry?.click());
		await settle();
		expect(mocks.slo).toHaveBeenCalledTimes(2);
		expect(host.textContent).toContain(
			"Validation metrics are temporarily unavailable.",
		);
		expect(host.querySelector("button")).toBeNull();
	} finally {
		act(() => root.unmount());
	}
});
