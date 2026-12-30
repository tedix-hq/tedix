import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { ChatConnectionRequest } from "@/lib/workspace-chat-state";
import { ConnectionRequestCard } from "./workspace-chat-connect-card";

const oauth = vi.hoisted(() => ({
	start: vi.fn(),
	personal: true,
	canManageApps: false,
}));
vi.mock("@/lib/app-permissions", () => ({
	useCanManageApps: () => oauth.canManageApps,
}));
vi.mock("@/lib/connections-actions", () => ({
	startOauthConnect: oauth.start,
}));
vi.mock("@/lib/connections-permissions", () => ({
	useCanManageConnections: () => !oauth.personal,
	useCanManagePersonalConnections: () => oauth.personal,
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		apps: { getGatewayMembership: vi.fn(), setGatewayMembership: vi.fn() },
		connections: { listProviders: vi.fn(), getConnectionsOverview: vi.fn() },
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient();
	oauth.start.mockReset();
	oauth.personal = true;
	vi.clearAllMocks();
	oauth.canManageApps = false;
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

const personal: ChatConnectionRequest = {
	requestId: "t1:calendar",
	resourceId: "calendar",
	resourceName: "Team calendar",
	providerId: "example-calendar",
	service: "Example Calendar",
	connectionScope: "personal",
	reason: "To check the dates of the open challenges.",
};
function render(request: ChatConnectionRequest, onResumeRead?: () => boolean) {
	client.setQueryData(connectionProvidersQueryOptions().queryKey, {
		data: [
			{
				appId: personal.providerId,
				name: personal.service,
				description: null,
				enabled: true,
				availableScopes: [],
				logoUrl: null,
				connectionType: "oauth",
				registrationMode: "pre_registered",
				supportedScopes: ["user", "tenant"],
				tokenScope: "user",
				recommendedScope: "user",
				accountMode: "multiple",
				availableAccountModes: ["multiple"],
				referencedByOrg: true,
			},
		],
	});
	client.setDefaultOptions({ queries: { staleTime: Infinity } });
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<ConnectionRequestCard request={request} onResumeRead={onResumeRead} />
			</QueryClientProvider>,
		),
	);
	const card = host.querySelector<HTMLElement>(
		'[data-testid="workspace-chat-connect"]',
	);
	if (!card) throw new Error("The Connect card did not render");
	return card;
}

import { osApi } from "@/lib/api";
import {
	connectionProvidersQueryOptions,
	connectionsOverviewQueryOptions,
} from "@/lib/query-options/connections";

describe("the Connect card in workspace chat", () => {
	it("requires a separate decision to expose a confirmed account’s direct app to agents", async () => {
		oauth.canManageApps = true;

		const mock = (method: unknown) => method as ReturnType<typeof vi.fn>;
		mock(osApi.connections.getConnectionsOverview).mockResolvedValue({
			rows: [
				{
					provider: { appId: personal.providerId },
					connection: { status: "connected", tokenScope: "user" },
					referencesComplete: true,
					references: [
						{ source: "aggregate", appId: "gateway" },
						{ source: "app", appId: "calendar", appSlug: "calendar" },
					],
				},
			],
		});
		mock(osApi.apps.getGatewayMembership).mockResolvedValue({
			gateway: { id: "gateway" },
			enabled: false,
		});
		const card = render(personal);

		await vi.waitFor(() =>
			expect(card.textContent).toContain("Enable calendar for agents"),
		);
		expect(card.textContent).toContain("Connected");
		expect(oauth.start).not.toHaveBeenCalled();
		expect(osApi.apps.setGatewayMembership).not.toHaveBeenCalled();
		await act(async () => card.querySelector("button")!.click());
		expect(osApi.apps.setGatewayMembership).toHaveBeenCalledExactlyOnceWith({
			appId: "calendar",
			enabled: true,
		});
	});

	it.each(["combined", "only", "changed"])(
		"binds organization enablement to the selected app: %s",
		async (mode) => {
			oauth.personal = false;
			oauth.canManageApps = true;
			const resume = vi.fn(() => true);
			const mock = (method: unknown) => method as ReturnType<typeof vi.fn>;
			let signedIn = false;
			mock(osApi.connections.getConnectionsOverview).mockImplementation(
				async () => ({
					rows: [
						{
							provider: { appId: personal.providerId },
							scope: "tenant",
							connection: signedIn
								? { status: "connected", tokenScope: "tenant" }
								: null,
							referencesComplete: true,
							references: [
								{
									source: "app",
									appId: signedIn && mode === "changed" ? "other" : "calendar",
									appSlug: "calendar",
								},
							],
						},
					],
				}),
			);
			mock(osApi.apps.getGatewayMembership).mockResolvedValue({
				gateway: { id: "gateway" },
				enabled: false,
			});
			mock(osApi.apps.setGatewayMembership).mockResolvedValue({});
			oauth.start.mockImplementationOnce(async () => {
				signedIn = true;
				return "external";
			});
			const card = render(
				{ ...personal, connectionScope: "organization", resumeRead: true },
				resume,
			);
			await vi.waitFor(() =>
				expect(card.textContent).toContain("Connect & enable"),
			);
			expect(osApi.apps.setGatewayMembership).not.toHaveBeenCalled();
			const action = Array.from(card.querySelectorAll("button")).find((b) =>
				b.textContent?.includes(
					mode === "only" ? "Connect only" : "Connect & enable",
				),
			);
			await act(async () => action!.click());
			await vi.waitFor(() => expect(card.textContent).toContain("Connected"));
			if (mode === "combined") {
				await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
				expect(osApi.apps.setGatewayMembership).toHaveBeenCalledExactlyOnceWith(
					{ appId: "calendar", enabled: true },
				);
			} else expect(osApi.apps.setGatewayMembership).not.toHaveBeenCalled();
			if (mode === "changed") expect(resume).not.toHaveBeenCalled();
		},
	);
	it.each(["external", "popup"])(
		"resumes a read once after exact confirmation via %s",
		async (mode) => {
			const resume = vi.fn(() => true);
			const inventory = (id: string) => ({
				rows: [
					{
						provider: { appId: personal.providerId },
						connectionInstanceId: id,
						connection: { status: "connected", tokenScope: "user" },
					},
				],
			});
			const key = connectionsOverviewQueryOptions({
				scope: "personal",
				providerId: personal.providerId,
			}).queryKey;
			const save = (id: string) => client.setQueryData([...key], inventory(id));
			save("requested");
			(
				osApi.connections.getConnectionsOverview as ReturnType<typeof vi.fn>
			).mockResolvedValue(inventory("other"));
			oauth.start.mockResolvedValueOnce(
				mode === "external" ? "external" : undefined,
			);
			const card = render(
				{
					...personal,
					reconnect: true,
					resumeRead: true,
					connectionInstanceId: "requested",
				},
				resume,
			);
			await act(async () => card.querySelector("button")!.click());
			await act(async () => {
				await vi.waitFor(() =>
					expect(client.getQueryData(key)).toEqual(inventory("other")),
				);
			});
			expect(resume).not.toHaveBeenCalled();
			await act(async () => {
				save("requested");
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(resume).toHaveBeenCalledTimes(1);
			await act(async () => {
				save("requested");
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(resume).toHaveBeenCalledTimes(1);
		},
	);

	it("reconnects the exact expired account and updates the same card after confirmation", async () => {
		const completion = Promise.withResolvers<void>();
		oauth.start.mockReturnValueOnce(completion.promise);
		const card = render({
			...personal,
			reconnect: true,
			connectionInstanceId: "expired-account",
		});
		expect(card.textContent).toContain("Example Calendar");
		const button = card.querySelector("button")!;
		expect(button.textContent).toBe("Reconnect account");
		act(() => button.click());
		expect(oauth.start).toHaveBeenCalledWith({
			appId: personal.providerId,
			effectiveScope: "user",
			registrationMode: "pre_registered",
			connectionInstanceId: "expired-account",
		});
		expect(button.disabled).toBe(true);
		expect(card.textContent).not.toContain("Connected");
		await act(async () => completion.resolve());
		expect(card.textContent).toContain("Connected");
		expect(card.querySelector("button")).toBeNull();
	});
});
