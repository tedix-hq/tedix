import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { AnalyticsSection } from "./app-analytics-sections";

it.each([
	{ initialData: undefined, message: "could not be loaded", stale: false },
	{
		initialData: "Cached event",
		message: "could not be refreshed",
		stale: true,
	},
])(
	"keeps a failed analytics read visible: $message",
	async ({ initialData, message, stale }) => {
		const client = new QueryClient();
		try {
			const observer = new QueryObserver<string>(client, {
				queryKey: ["test-app-analytics-section"],
				queryFn: async () => {
					throw new Error("Read failed");
				},
				initialData,
				retry: false,
			});
			const query = await observer.refetch();
			const html = renderToStaticMarkup(
				<AnalyticsSection label="Recent activity" query={query}>
					{(data) => <p>{data}</p>}
				</AnalyticsSection>,
			);

			expect(html).toContain(`Recent activity ${message}.`);
			expect(html.includes("Showing earlier data")).toBe(stale);
			expect(html.includes("Cached event")).toBe(stale);
		} finally {
			client.clear();
		}
	},
);
