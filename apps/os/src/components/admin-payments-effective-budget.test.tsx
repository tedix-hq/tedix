import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { validateAdminPaymentsSearch } from "@/lib/admin-payments-search";
import { EffectiveBudgetLookup } from "./admin-payments-effective-budget";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const lookup = vi.hoisted(() =>
	vi.fn<(_input: unknown) => Promise<{ policy: null }>>().mockResolvedValue({
		policy: null,
	}),
);

vi.mock("@/lib/query-options/billing", () => ({
	mcpPaymentsEffectivePolicyQueryOptions: (input: unknown) => ({
		queryKey: ["effective-policy", input],
		queryFn: () => lookup(input),
	}),
}));

it.each(["eip155:8453", undefined])(
	"starts the lookup only when the page supplies a network (%s)",
	async (network) => {
		lookup.mockClear();
		const client = new QueryClient();
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<EffectiveBudgetLookup
							search={validateAdminPaymentsSearch({
								__TSearchSchemaInput__: "TSearchSchemaInput",
								app: "example-app",
								tool: "paid-tool",
								network,
							})}
						/>
					</QueryClientProvider>,
				);
			});

			if (network) {
				expect(lookup).toHaveBeenCalledExactlyOnceWith({
					appSlug: "example-app",
					toolId: "paid-tool",
					network,
				});
			} else {
				expect(lookup).not.toHaveBeenCalled();
				expect(host.querySelector("button")?.disabled).toBe(true);
			}
		} finally {
			act(() => root.unmount());
			client.clear();
			host.remove();
		}
	},
);
