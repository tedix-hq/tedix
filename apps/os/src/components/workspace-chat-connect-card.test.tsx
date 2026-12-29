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

const oauth = vi.hoisted(() => ({ start: vi.fn(), personal: true }));
vi.mock("@/lib/connections-actions", () => ({
	startOauthConnect: oauth.start,
}));
vi.mock("@/lib/connections-permissions", () => ({
	useCanManageConnections: () => false,
	useCanManagePersonalConnections: () => oauth.personal,
}));
vi.mock("@/lib/api", () => ({
	osApi: {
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
				supportedScopes: ["user"],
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
		expect(card.textContent).toContain("Reconnect Example Calendar");
		const button = card.querySelector("button")!;
		expect(button.textContent).toBe("Reconnect account");
		act(() => button.click());
		expect(oauth.start).toHaveBeenCalledWith({
			appId: personal.providerId,
			effectiveScope: "user",
			registrationMode: "pre_registered",
			connectionInstanceId: "expired-account",
			stayOnPage: true,
		});
		expect(button.disabled).toBe(true);
		expect(card.textContent).not.toContain("Connected");
		await act(async () => completion.resolve());
		expect(card.textContent).toContain("Connected");
		expect(card.querySelector("button")).toBeNull();
	});
});
