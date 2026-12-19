import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { SourceRow } from "./app-content-source-row";
import { SOURCE_TYPE_LABELS } from "./app-content-source-types";

it("labels each content source row with the same name the add form offers", () => {
	const queryClient = new QueryClient();
	for (const [sourceType, label] of Object.entries(SOURCE_TYPE_LABELS)) {
		const source = {
			id: "source-1",
			sourceType,
			sourceUrl: "https://docs.example.com",
			title: null,
			lastIngestStatus: "success",
			lastIngestedAt: null,
			lastError: null,
			documentCount: null,
		} as unknown as Parameters<typeof SourceRow>[0]["source"];
		const html = renderToStaticMarkup(
			<QueryClientProvider client={queryClient}>
				<table>
					<tbody>
						<SourceRow source={source} appId="app-1" canManage />
					</tbody>
				</table>
			</QueryClientProvider>,
		);
		expect(html).toContain(`>${label}<`);
	}
	expect(SOURCE_TYPE_LABELS.rss).toBe("RSS feed");
	expect(SOURCE_TYPE_LABELS.pdf).toBe("PDF");
});
