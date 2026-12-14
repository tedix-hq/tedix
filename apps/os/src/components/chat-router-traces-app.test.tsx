import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { ChatRouterTracesApp } from "./chat-router-traces-app";

const session = vi.hoisted(() => ({ role: "admin" }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { role: session.role } },
	}),
}));
vi.mock("@/lib/query-options/harness", () => ({
	kernelTraceBundlesQueryOptions: (limit: number) => ({
		queryKey: ["kernel-traces", limit],
	}),
}));

it("shows run, time, size and outcome to admins and hides cached traces from members", () => {
	const client = new QueryClient();
	client.setQueryData(["kernel-traces", 10], {
		bundles: [
			{
				id: "bundle-1",
				runId: "home-run-1",
				createdAt: "2026-12-11T09:00:00Z",
				sizeBytes: 2048,
				outcome: "success",
			},
		],
	});
	const app = () =>
		renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<ChatRouterTracesApp limit={10} />
			</QueryClientProvider>,
		);
	const html = app();
	expect(html).toContain('aria-label="Recent Home run records"');
	expect(html).toContain("home-run-1");
	expect(html).toContain('dateTime="2026-12-11T09:00:00Z"');
	expect(html).toContain("2 KB");
	expect(html).toContain("Succeeded");

	session.role = "member";
	expect(app()).not.toContain("home-run-1");
});
