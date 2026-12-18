import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { SiteSearchConsole } from "./site-search-console";

it("explains why Search Console is unavailable for a site URL without a scheme", () => {
	const client = new QueryClient();
	const markup = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<SiteSearchConsole appId="example" siteUrl="example.com" canManage />
		</QueryClientProvider>,
	);

	expect(markup).toContain("Search Console needs a site URL");
	expect(client.getQueryCache().getAll()).toHaveLength(0);
});
