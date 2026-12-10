import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const apply = vi.fn();

vi.mock("@/lib/api", () => ({
	osApi: { osApprovalRules: { apply: () => apply() } },
}));
vi.mock("@/lib/os-query-options", () => ({
	approvalRulesQueryOptions: () => ({
		queryKey: ["rules"],
		queryFn: async () => ({ items: [] }),
	}),
	osQuery: {
		mcpGovernance: {
			listActionTypeOptIns: {
				queryOptions: () => ({
					queryKey: ["grants"],
					queryFn: async () => ({ data: [] }),
				}),
			},
		},
	},
	osQueryKeys: {
		approvalRules: () => ["rules"],
		approvals: () => ["approvals"],
	},
}));
vi.mock("@/components/organization-auto-approval", () => ({
	OrganizationAutoApproval: () => null,
}));
vi.mock("@/components/tenant-tool-policies", () => ({
	TenantToolPolicies: () => null,
}));
vi.mock("@/components/governance-overview", () => ({
	GovernanceOverview: () => null,
}));
vi.mock("@/components/provider-identity-profiles", () => ({
	ProviderIdentityProfiles: () => null,
}));
import { ActivityAutoApproval } from "./activity-auto-approval";

let root: ReturnType<typeof createRoot> | undefined;

async function render(canChange: boolean) {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		root!.render(
			<QueryClientProvider client={client}>
				<ActivityAutoApproval canChange={canChange} />
			</QueryClientProvider>,
		),
	);
	return host;
}

const findButton = (host: HTMLElement) =>
	[...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Apply rules now",
	);

afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	document.body.innerHTML = "";
	apply.mockReset();
});

describe("ActivityAutoApproval apply rules", () => {
	it("hides the button from a viewer who cannot change rules", async () => {
		const host = await render(false);
		expect(findButton(host)).toBeUndefined();
	});

	it("applies the rules and reports how many approvals were resolved", async () => {
		apply.mockResolvedValue({
			resolved: 2,
			ruleMatches: [
				{ approvalId: "a1", ruleId: "r1" },
				{ approvalId: "a2", ruleId: "r1" },
			],
		});
		const host = await render(true);
		const button = findButton(host);
		expect(button).toBeTruthy();
		await act(async () => button!.click());
		expect(apply).toHaveBeenCalledTimes(1);
		expect(host.textContent).toContain("2 approvals resolved");
	});
});
