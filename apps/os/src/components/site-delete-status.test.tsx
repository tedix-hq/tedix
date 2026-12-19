import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import {
	type DeprovisionReceipt,
	SiteDeleteStatus,
	storeDeprovisionReceipt,
} from "./site-delete-status";

vi.mock("@tanstack/react-query", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-query")>()),
	useQuery: vi.fn(),
}));

const stored: DeprovisionReceipt = {
	operationId: "op-mine",
	siteId: "site-1",
	slug: "docs",
	name: "Docs",
	status: "running",
	stage: "Deleting routes",
	deleted: [],
	errors: [],
};

it("stops polling and shows the newer finished cleanup when the server reports a different operation", () => {
	storeDeprovisionReceipt(stored);
	const newer = {
		...stored,
		operationId: "op-other-tab",
		status: "succeeded" as const,
		stage: "Done",
		deleted: ["route", "bucket"],
	};
	vi.mocked(useQuery).mockReturnValue({
		data: newer,
		isError: false,
	} as unknown as ReturnType<typeof useQuery>);

	const html = renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>
			<SiteDeleteStatus />
		</QueryClientProvider>,
	);

	const { refetchInterval } = vi.mocked(useQuery).mock
		.calls[0]![0] as unknown as {
		refetchInterval: (query: { state: { data: unknown } }) => number | false;
	};
	expect(refetchInterval({ state: { data: newer } })).toBe(false);
	expect(
		refetchInterval({ state: { data: { ...newer, status: "running" } } }),
	).toBe(3_000);
	expect(html).toContain("Operation op-other-tab");
	expect(html).toContain("replaced operation op-mine");
	expect(html).toContain("docs was deleted. 2 resources removed.");
	storeDeprovisionReceipt(null);
});
