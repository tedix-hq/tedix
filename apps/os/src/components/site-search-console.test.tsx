import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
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

function render(url = siteUrl) {
	return act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<SiteSearchConsole appId="site-app" siteUrl={url} canManage />
			</QueryClientProvider>,
		),
	);
}

function button(label: string) {
	return [...host.querySelectorAll("button")].find(
		(button) => button.textContent === label,
	);
}

it("explains the required scheme without requesting analytics for an invalid URL", async () => {
	await render("example.com");
	expect(host.textContent).toContain("https://");
	expect(querySearchAnalytics).not.toHaveBeenCalled();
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
	await vi.waitFor(() => expect(button("Try again")).toBeDefined());
	expect(button("Show verification token")).toBeUndefined();

	await act(async () => button("Try again")!.click());
	await vi.waitFor(() => expect(host.textContent).toContain(domain));
});

it("offers verification when both property lookups report missing property access", async () => {
	querySearchAnalytics
		.mockRejectedValueOnce(unverified(siteUrl))
		.mockRejectedValueOnce(unverified(domain));

	await render();
	await vi.waitFor(() =>
		expect(button("Show verification token")).toBeDefined(),
	);
});
