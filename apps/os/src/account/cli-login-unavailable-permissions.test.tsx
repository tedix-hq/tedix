import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { CliLoginUnavailablePermissions } from "./cli-login-unavailable-permissions";

const offers = vi.hoisted(() => vi.fn());
vi.mock("@/account/query-options", () => ({
	offeredConnectionScopesQueryOptions: (organizationIds: string[]) => ({
		queryKey: ["offers", organizationIds],
		queryFn: offers,
		retry: false,
	}),
}));

const organizations = [
	{ organizationId: "a", name: "Example" },
	{ organizationId: "b", name: "Sample" },
];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	offers.mockReset();
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

async function show(scopes: string[]) {
	await act(async () =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<CliLoginUnavailablePermissions
					organizations={organizations}
					scopes={scopes}
				/>
			</QueryClientProvider>,
		),
	);
	await vi.waitFor(async () => {
		await act(async () => {});
		expect(host.textContent).not.toContain("Checking");
	});
	return host.textContent;
}

const chosen = ["mcp:work.read", "connections.read", "connections.execute"];

it("names only the organization that lacks a chosen permission", async () => {
	offers.mockResolvedValue({
		data: [
			{
				organizationId: "a",
				offered: ["connections.read", "connections.execute"],
			},
			{ organizationId: "b", offered: [] },
		],
	});
	const text = await show(chosen);
	expect(text).toContain("Not available for Sample");
	expect(text).not.toContain("Example");
	expect(host.querySelectorAll("li")).toHaveLength(2);
});

it("never presents an unread list as not available", async () => {
	offers.mockRejectedValue(new Error("offline"));
	const text = await show(chosen);
	expect(text).not.toContain("Not available for");
	expect(text).toContain("Example, Sample");
});

it("asks nothing when no connected-app permission is chosen", async () => {
	expect(await show(["mcp:work.read"])).toBe("");
	expect(offers).not.toHaveBeenCalled();
});
