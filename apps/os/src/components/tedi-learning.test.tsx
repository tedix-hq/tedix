import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		flywheelHealth: {
			learningCurves: {
				queryOptions: ({ input }: { input: { tediId: string } }) => ({
					queryKey: ["learning-curves-test", input.tediId],
					queryFn: () => new Promise(() => {}),
				}),
			},
		},
	},
}));

import { TediLearning } from "./tedi-learning";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("shows a skeleton while loading", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TediLearning tediId="tedi-1" />
				</QueryClientProvider>,
			),
		);
		expect(host.querySelector('[data-slot="skeleton"]')).not.toBeNull();
		expect(host.textContent).not.toContain("Loading");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
