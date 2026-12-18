import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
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

it("restricts controls to owners and saves opt-in, lead changes and opt-out without losing other leads", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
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
	client.setQueryData(
		osQuery.externalAgentIdentity.listPrincipals.queryOptions({
			input: { organizationId: "org", limit: 500 },
		}).queryKey,
		[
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
		],
	);
	client.setQueryData(
		osQuery.members.listMembers.queryOptions({
			input: { organizationId: "org", status: "active", limit: 100, offset: 0 },
		}).queryKey,
		{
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
		},
	);
	const render = () =>
		root.render(
			<QueryClientProvider client={client}>
				<DelegatedApprovalSettingsApp organizationId="org" />
			</QueryClientProvider>,
		);
	const flush = async () => {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
	};
	try {
		state.role = "admin";
		await act(async () => render());
		expect(host.textContent).toContain("Only the organization owner");
		expect(host.querySelector("button")).toBeNull();
		state.role = "owner";
		await act(async () => render());
		await flush();
		const toggle = host.querySelector<HTMLElement>('[role="switch"]')!;
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		await act(async () => toggle.click());
		const trigger = host.querySelector<HTMLElement>(
			'[role="combobox"][aria-label^="Lead agent for"]',
		)!;
		await act(async () => trigger.click());
		const options = Array.from(
			document.body.querySelectorAll<HTMLElement>('[role="option"]'),
		);
		expect(options.map((option) => option.textContent)).toContain(
			"Independent lead",
		);
		expect(options.map((option) => option.textContent)).not.toContain(
			"Same login",
		);
		const independentOption = options.find(
			(option) => option.textContent === "Independent lead",
		)!;
		await act(async () => independentOption.click());
		const save = () =>
			Array.from(host.querySelectorAll("button")).find(
				(button) => button.textContent === "Save approval settings",
			)!;
		await act(async () => save().click());
		await flush();
		expect(policy).toEqual({
			enabled: true,
			leadAgents: {
				other: "00000000-0000-4000-8000-000000000001",
				person: "00000000-0000-4000-8000-000000000002",
			},
		});
		await act(async () => toggle.click());
		await act(async () => save().click());
		await flush();
		expect(policy).toEqual({
			enabled: false,
			leadAgents: {
				other: "00000000-0000-4000-8000-000000000001",
				person: "00000000-0000-4000-8000-000000000002",
			},
		});
	} finally {
		state.role = "owner";
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});

it("shows access loading and retry, then explains an empty people page after it loads", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const never = () => new Promise<never>(() => {});
	let resolveOrganization!: () => void;
	vi.mocked(osApi.organizations.get).mockImplementation(
		() =>
			new Promise((resolve) => {
				resolveOrganization = () =>
					resolve({ id: "org", metadata: {} } as Awaited<
						ReturnType<typeof osApi.organizations.get>
					>);
			}),
	);
	vi.mocked(osApi.externalAgentIdentity.listPrincipals).mockImplementation(
		never,
	);
	vi.mocked(osApi.members.listMembers).mockImplementation(never);
	const render = () =>
		root.render(
			<QueryClientProvider client={client}>
				<DelegatedApprovalSettingsApp organizationId="org" />
			</QueryClientProvider>,
		);
	try {
		state.role = undefined;
		await act(async () => render());
		expect(
			host.querySelector('[aria-busy="true"] [data-slot="skeleton"]'),
		).not.toBeNull();
		expect(host.textContent).not.toContain("Only the organization owner");

		state.error = new Error("Context request failed");
		await act(async () => render());
		expect(host.querySelector('[role="alert"]')?.textContent).toContain(
			"Delegated approval access could not be loaded",
		);
		expect(host.textContent).not.toContain("Only the organization owner");
		const retry = Array.from(host.querySelectorAll("button")).find(
			(button) => button.textContent === "Retry",
		);
		expect(retry).toBeDefined();
		await act(async () => retry!.click());
		expect(state.refetch).toHaveBeenCalledOnce();

		state.error = null;
		state.role = "owner";
		await act(async () => render());
		const settings = host.querySelector(
			'[data-testid="approval-settings-skeleton"]',
		)!;
		expect(settings.getAttribute("aria-busy")).toBe("true");
		expect(settings.querySelector('[data-slot="skeleton"]')).not.toBeNull();
		expect(host.textContent).not.toContain("Loading");
		await act(async () => {
			resolveOrganization();
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		const people = host.querySelector(
			'[data-testid="people-agents-skeleton"]',
		)!;
		expect(
			host.querySelector('[data-testid="approval-settings-skeleton"]'),
		).toBeNull();
		expect(people.getAttribute("aria-busy")).toBe("true");
		expect(
			people.querySelectorAll('[data-slot="skeleton"]').length,
		).toBeGreaterThan(0);
		expect(host.textContent).not.toContain("Loading");
		expect(host.textContent).not.toContain("No people on this page.");

		await act(async () => {
			client.setQueryData(
				osQuery.externalAgentIdentity.listPrincipals.queryOptions({
					input: { organizationId: "org", limit: 500 },
				}).queryKey,
				[],
			);
			client.setQueryData(
				osQuery.members.listMembers.queryOptions({
					input: {
						organizationId: "org",
						status: "active",
						limit: 100,
						offset: 0,
					},
				}).queryKey,
				{
					data: [],
					pagination: { limit: 100, offset: 0, total: 0, hasMore: false },
				},
			);
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(host.textContent).toContain("No people on this page.");
	} finally {
		state.role = "owner";
		state.error = null;
		state.refetch.mockClear();
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});
