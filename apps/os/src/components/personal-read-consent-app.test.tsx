import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({ list: vi.fn(), allow: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: {
		personalResourceDelegations: { list: mocks.list },
		osWorkspaces: {
			schedules: { allowPersonalRead: mocks.allow, list: vi.fn() },
			resources: { list: vi.fn() },
		},
	},
}));
import { PersonalReadConsentApp } from "./personal-read-consent-app";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const config = {
	version: 1 as const,
	skillId: "22222222-2222-4222-8222-222222222222",
	resourceId: "33333333-3333-4333-8333-333333333333",
	workerName: "research tedi",
	providers: [
		{ id: "google-gmail", name: "Gmail" },
		{ id: "google-calendar", name: "Calendar" },
	],
};
beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue([]);
	mocks.allow.mockReset().mockResolvedValue({
		status: "allowed",
		grantId: "grant-1",
		blockedBy: [],
	});
});
async function settle() {
	await act(async () => {
		await new Promise((done) => setTimeout(done, 10));
	});
}
async function mount() {
	const node = document.createElement("div");
	document.body.append(node);
	const root = createRoot(node);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<PersonalReadConsentApp workspaceId={workspaceId} config={config} />
			</QueryClientProvider>,
		),
	);
	await settle();
	return {
		node,
		close: async () => {
			await act(async () => root.unmount());
			client.clear();
			node.remove();
		},
	};
}
it("grants both declared providers only after the person clicks", async () => {
	const view = await mount();
	try {
		expect(mocks.allow).not.toHaveBeenCalled();
		await act(async () => view.node.querySelector("button")!.click());
		await settle();
		expect(mocks.allow.mock.calls.map(([input]) => input)).toEqual(
			config.providers.map((provider) => ({
				workspaceId,
				resourceId: config.resourceId,
				providerId: provider.id,
			})),
		);
	} finally {
		await view.close();
	}
});

it("retries a failed grants read and restores the allow button", async () => {
	mocks.list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
	const view = await mount();
	try {
		const allow = view.node.querySelector("button")!;
		const alert = view.node.querySelector('[role="alert"]');
		const retry = alert?.querySelector("button");
		expect(alert?.textContent).toContain(
			"Couldn't load your read-only access.",
		);
		expect(view.node.textContent).not.toContain("Failed to fetch");
		expect(allow.disabled).toBe(true);
		expect(retry?.textContent).toBe("Try again");

		await act(async () => retry!.click());
		await settle();

		expect(mocks.list).toHaveBeenCalledTimes(2);
		expect(mocks.allow).not.toHaveBeenCalled();
		expect(view.node.querySelector('[role="alert"]')).toBeNull();
		expect(allow.disabled).toBe(false);
	} finally {
		await view.close();
	}
});
