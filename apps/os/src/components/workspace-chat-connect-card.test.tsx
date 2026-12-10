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
import {
	ConnectionRequestCard,
	connectionRequestHref,
} from "./workspace-chat-connect-card";

const oauth = vi.hoisted(() => ({ start: vi.fn(), personal: true }));
vi.mock("@/lib/connections-actions", () => ({
	startOauthConnect: oauth.start,
	useCanManageConnections: () => false,
	useCanManagePersonalOauthConnections: () => oauth.personal,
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
const shared: ChatConnectionRequest = {
	requestId: "t1:crm",
	resourceId: "crm",
	resourceName: "Partner accounts",
	providerId: "example crm/eu",
	service: "Example CRM",
	connectionScope: "organization",
};

function render(request: ChatConnectionRequest) {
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
				<ConnectionRequestCard request={request} />
			</QueryClientProvider>,
		),
	);
	const card = host.querySelector<HTMLElement>(
		'[data-testid="workspace-chat-connect"]',
	);
	if (!card) throw new Error("The Connect card did not render");
	return card;
}

import { connectionProvidersQueryOptions } from "@/lib/os-query-options";

describe("the Connect card in workspace chat", () => {
	it("offers personal OAuth from the card", () => {
		expect(connectionRequestHref(personal)).toBe(
			"/account/connections?connect=example-calendar",
		);
		const card = render(personal);
		expect(card.dataset.scope).toBe("personal");
		expect(card.textContent).toContain("Connect Example Calendar");
		expect(card.textContent).toContain("Team calendar");
		expect(card.textContent).toContain(
			"To check the dates of the open challenges.",
		);
		expect(card.textContent).toContain("Connect yours to use it here.");
		expect(card.querySelector("button")?.textContent).toBe("Connect account");
	});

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

	it("sends an organization source to the organization's connections", () => {
		expect(connectionRequestHref(shared)).toBe(
			"/admin/connections?connect=example+crm%2Feu",
		);
		const card = render(shared);
		const link = card.querySelector("a")!;
		expect(card.dataset.scope).toBe("organization");
		expect(card.textContent).toContain("Connect Example CRM");
		expect(card.textContent).toContain("An organization admin connects it.");
		expect(link.getAttribute("href")).toBe(
			"/admin/connections?connect=example+crm%2Feu",
		);
		expect(link.textContent).toBe("Open connections");
	});
});
