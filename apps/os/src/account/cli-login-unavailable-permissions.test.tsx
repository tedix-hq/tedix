import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { CliLoginPage } from "./cli-login-page";
import {
	CliLoginUnavailablePermissions,
	useCliLoginConnectionOffers,
} from "./cli-login-unavailable-permissions";

const offers = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("@/lib/use-os-identity", () => ({ useOsIdentity: () => ({}) }));
vi.mock("@/account/use-os-onboarding-state", () => ({
	useOsOnboardingState: () => ({ isReady: true }),
}));
vi.mock("@/account/organization-onboarding-form", () => ({
	OrganizationOnboardingForm: () => null,
}));
vi.mock("@/account/query-options", () => ({
	cliWorkspacesDirectoryQueryOptions: () => ({
		queryKey: ["organizations"],
		queryFn: async () => ({
			data: organizations.map(({ organizationId, name }) => ({
				org: {
					organizationId,
					name,
					slug: organizationId,
					descopeTenantId: organizationId,
					provisionComplete: true,
				},
			})),
		}),
	}),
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

function Availability({ scopes }: { scopes: string[] }) {
	const result = useCliLoginConnectionOffers(organizations, scopes, true);
	return (
		<CliLoginUnavailablePermissions
			organizations={organizations}
			scopes={scopes}
			offers={result}
		/>
	);
}

async function show(scopes: string[]) {
	await act(async () =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<Availability scopes={scopes} />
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

it("keeps Continue sign-in disabled until the organization warnings can appear", async () => {
	const lookup = Promise.withResolvers<{
		data: { organizationId: string; offered: string[] }[];
	}>();
	offers.mockReturnValue(lookup.promise);
	const originalUrl = window.location.href;
	const button = (label: string) =>
		Array.from(host.querySelectorAll("button")).find(
			(element) => element.textContent?.trim() === label,
		);
	const click = async (label: string) => {
		const target = button(label);
		expect(target?.disabled).toBe(false);
		await act(async () => target?.click());
	};
	window.history.replaceState(
		null,
		"",
		"/cli/login?port=49152&state=test&access=tasks",
	);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<CliLoginPage />
				</QueryClientProvider>,
			),
		);
		await click("Choose organizations");
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(button("Select all current organizations")?.disabled).toBe(false);
		});
		await click("Select all current organizations");
		await click("Review access for 2 organizations");
		expect(host.textContent).toContain(
			"Checking which connected-app permissions",
		);
		expect(button("Continue sign-in")?.disabled).toBe(true);

		lookup.resolve({
			data: [
				{
					organizationId: "a",
					offered: ["connections.read", "connections.execute"],
				},
				{ organizationId: "b", offered: [] },
			],
		});
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.textContent).toContain("Not available for Sample");
			expect(host.textContent).not.toContain("Not available for Example");
			expect(button("Continue sign-in")?.disabled).toBe(false);
		});
	} finally {
		window.history.replaceState(null, "", originalUrl);
	}
});
