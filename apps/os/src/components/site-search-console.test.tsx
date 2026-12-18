import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { SiteSearchConsole } from "./site-search-console";

const querySearchAnalytics = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: {
		seo: {
			querySearchAnalytics,
			registerGoogleProperty: vi.fn(),
			verifyGoogle: vi.fn(),
		},
	},
}));

const siteUrl = "https://example.com/";
const domain = "sc-domain:example.com";
const unverified = (property: string) =>
	Object.assign(
		new Error(
			`GSC API POST https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/searchAnalytics/query failed: 403 {"error":{"message":"User does not have sufficient permission for site '${property}'."}}`,
		),
		{ code: "FORBIDDEN" },
	);

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	querySearchAnalytics.mockReset();
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	client = new QueryClient();
});

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	host.remove();
	vi.unstubAllGlobals();
});

function render() {
	return act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<SiteSearchConsole appId="site-app" siteUrl={siteUrl} canManage />
			</QueryClientProvider>,
		),
	);
}

function button(label: string) {
	return [...host.querySelectorAll("button")].find(
		(button) => button.textContent === label,
	);
}

it("explains why Search Console is unavailable for a site URL without a scheme", () => {
	const markup = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<SiteSearchConsole appId="example" siteUrl="example.com" canManage />
		</QueryClientProvider>,
	);

	expect(markup).toContain("Search Console needs a site URL");
	expect(client.getQueryCache().getAll()).toHaveLength(0);
});

it("shows Retry if the domain lookup fails after the URL prefix is unverified", async () => {
	querySearchAnalytics
		.mockRejectedValueOnce(unverified(siteUrl))
		.mockRejectedValueOnce(
			Object.assign(new Error("Bad Gateway"), { code: "BAD_GATEWAY" }),
		)
		.mockRejectedValueOnce(unverified(siteUrl))
		.mockResolvedValueOnce({ siteUrl: domain, rows: [] });

	await render();
	await vi.waitFor(() => expect(button("Retry")).toBeDefined());
	expect(button("Show verification token")).toBeUndefined();

	await act(async () => button("Retry")!.click());
	await vi.waitFor(() => expect(host.textContent).toContain(`for ${domain}`));
	expect(querySearchAnalytics).toHaveBeenCalledTimes(4);
});

it("offers verification when both property lookups report missing property access", async () => {
	querySearchAnalytics
		.mockRejectedValueOnce(unverified(siteUrl))
		.mockRejectedValueOnce(unverified(domain));

	await render();
	await vi.waitFor(() =>
		expect(button("Show verification token")).toBeDefined(),
	);
	expect(button("Retry")).toBeUndefined();
});
