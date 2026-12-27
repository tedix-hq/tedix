import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { DelegatedApprovalSettingsApp } from "./delegated-approval-settings-app";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
	role: "owner" as string | undefined,
	error: null as Error | null,
	refetch: vi.fn(),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: state.role
			? { organization: { id: "org" }, authority: { role: state.role } }
			: undefined,
		isPending: !state.role && !state.error,
		isError: !!state.error,
		error: state.error,
		refetch: state.refetch,
	}),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		organizations: { get: vi.fn(), update: vi.fn() },
		externalAgentIdentity: { listPrincipals: vi.fn() },
		members: { listMembers: vi.fn() },
	},
}));

let client: QueryClient;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	client.clear();
	state.role = "owner";
	state.error = null;
	vi.resetAllMocks();
});

const render = () =>
	act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<DelegatedApprovalSettingsApp organizationId="org" />
			</QueryClientProvider>,
		);
	});

const flushQueries = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});

const button = (label: string) =>
	Array.from(host.querySelectorAll("button")).find(
		(element) => element.textContent === label,
	)!;

it("restricts controls to owners and saves opt-in, lead changes and opt-out without losing other leads", async () => {
	let policy = {
		enabled: false,
		leadAgents: { other: "00000000-0000-4000-8000-000000000001" } as Record<
			string,
			string
		>,
	};
	vi.mocked(osApi.organizations.get).mockImplementation(
		async () =>
			({ id: "org", metadata: { delegatedApprovals: policy } }) as Awaited<
				ReturnType<typeof osApi.organizations.get>
			>,
	);
	vi.mocked(osApi.organizations.update).mockImplementation(async (input) => {
		const next = input.metadata!.delegatedApprovals!;
		policy = { enabled: next.enabled, leadAgents: next.leadAgents ?? {} };
		return { id: "org", metadata: { delegatedApprovals: policy } } as Awaited<
			ReturnType<typeof osApi.organizations.update>
		>;
	});
	const agentDefaults = {
		organizationId: "org",
		key: "agent",
		createdByType: "user" as const,
		createdById: "person",
		metadata: {},
		createdAt: "2026-11-21T00:00:00Z",
		updatedAt: "2026-11-21T00:00:00Z",
		platform: null,
		representedUserId: null,
		allowedScopes: null,
		expiresAt: null,
		lastSeenAt: null,
	};
	vi.mocked(osApi.externalAgentIdentity.listPrincipals).mockResolvedValue([
		{
			...agentDefaults,
			id: "00000000-0000-4000-8000-000000000002",
			displayName: "Independent lead",
			status: "active",
			credentialBindingType: "api_key",
			credentialBindingId: "key",
		},
		{
			...agentDefaults,
			id: "same-login",
			displayName: "Same login",
			status: "active",
			credentialBindingType: "owner_user",
			credentialBindingId: "person",
		},
	]);
	vi.mocked(osApi.members.listMembers).mockResolvedValue({
		data: [
			{
				id: "member",
				organizationId: "org",
				descopeUserId: "person-sub",
				avatarUrl: null,
				role: "owner",
				customPermissions: null,
				status: "active",
				invitedAt: null,
				invitedBy: null,
				inviteAcceptedAt: null,
				lastActiveAt: null,
				createdAt: null,
				updatedAt: null,
				userId: "person",
				kind: "human",
				name: "Person",
				email: "person@acme.test",
			},
		],
		pagination: { limit: 100, offset: 0, total: 1, hasMore: false },
	});

	state.role = "admin";
	await render();
	expect(host.textContent).toContain("Only the organization owner");
	expect(host.querySelector('[role="switch"]')).toBeNull();
	state.role = "owner";
	await render();
	await flushQueries();
	const toggle = host.querySelector<HTMLElement>(
		'[role="switch"][aria-label="Allow delegated approvals"]',
	)!;
	expect(toggle.getAttribute("aria-checked")).toBe("false");
	await act(async () => toggle.click());
	const trigger = host.querySelector<HTMLElement>(
		'[role="combobox"][aria-label="Lead agent for Person"]',
	)!;
	await act(async () => trigger.click());
	const options = Array.from(
		document.body.querySelectorAll<HTMLElement>('[role="option"]'),
	);
	expect(options.map((option) => option.textContent)).not.toContain(
		"Same login",
	);
	const independentOption = options.find(
		(option) => option.textContent === "Independent lead",
	)!;
	await act(async () => independentOption.click());
	await act(async () => button("Save approval settings").click());
	await flushQueries();
	expect(osApi.organizations.update).toHaveBeenNthCalledWith(1, {
		organizationId: "org",
		metadata: {
			delegatedApprovals: {
				enabled: true,
				leadAgents: {
					other: "00000000-0000-4000-8000-000000000001",
					person: "00000000-0000-4000-8000-000000000002",
				},
			},
		},
	});
	await act(async () => toggle.click());
	await act(async () => button("Save approval settings").click());
	await flushQueries();
	expect(osApi.organizations.update).toHaveBeenNthCalledWith(2, {
		organizationId: "org",
		metadata: {
			delegatedApprovals: {
				enabled: false,
				leadAgents: {
					other: "00000000-0000-4000-8000-000000000001",
					person: "00000000-0000-4000-8000-000000000002",
				},
			},
		},
	});
});

it("announces loading and retry, then shows the empty people state when requests finish", async () => {
	const organization =
		Promise.withResolvers<
			Awaited<ReturnType<typeof osApi.organizations.get>>
		>();
	const members =
		Promise.withResolvers<
			Awaited<ReturnType<typeof osApi.members.listMembers>>
		>();
	vi.mocked(osApi.organizations.get).mockReturnValue(organization.promise);
	vi.mocked(osApi.externalAgentIdentity.listPrincipals).mockResolvedValue([]);
	vi.mocked(osApi.members.listMembers).mockReturnValue(members.promise);

	state.role = undefined;
	await render();
	expect(
		host.querySelector(
			'[aria-label="Loading delegated approval access"][aria-busy="true"]',
		),
	).not.toBeNull();

	state.error = new Error("Context request failed");
	await render();
	expect(host.querySelector('[role="alert"]')?.textContent).toContain(
		"Delegated approval access could not be loaded",
	);
	await act(async () => button("Try again").click());
	expect(state.refetch).toHaveBeenCalledOnce();

	state.error = null;
	state.role = "owner";
	await render();
	expect(
		host.querySelector(
			'[data-testid="approval-settings-skeleton"][aria-busy="true"]',
		),
	).not.toBeNull();

	organization.resolve({ id: "org", metadata: {} } as Awaited<
		ReturnType<typeof osApi.organizations.get>
	>);
	await flushQueries();
	expect(
		host.querySelector(
			'[data-testid="people-agents-skeleton"][aria-busy="true"]',
		),
	).not.toBeNull();
	expect(host.textContent).not.toContain("No people on this page.");

	members.resolve({
		data: [],
		pagination: { limit: 100, offset: 0, total: 0, hasMore: false },
	});
	await flushQueries();
	expect(host.querySelector('[aria-busy="true"]')).toBeNull();
	expect(host.textContent).toContain("No people on this page.");
});
