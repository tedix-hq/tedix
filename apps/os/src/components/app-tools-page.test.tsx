import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AdapterSecretsDialog } from "./app-adapter-secret-bindings";
import { AppToolsPage } from "./app-tools-page";

const api = vi.hoisted(() => ({
	tools: vi.fn(),
	adapters: vi.fn(),
	gateway: vi.fn(),
	reviews: vi.fn(),
	listBindings: vi.fn(),
	validateBindings: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		appTools: { list: api.tools, listPendingReviews: api.reviews },
		appAdapters: { list: api.adapters },
		mcpServer: { previewToolScopes: api.gateway },
		adapterBindings: {
			listByAdapter: api.listBindings,
			validate: api.validateBindings,
		},
		appSecrets: { list: async () => ({ data: [] }) },
		secrets: { list: async () => ({ data: [] }) },
		userSettings: { getContext: async () => ({}) },
	},
}));
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<typeof import("@tanstack/react-router")>()),
	useParams: () => ({ appId: "11111111-1111-4111-8111-111111111111" }),
}));
vi.mock("@/lib/app-permissions", () => ({
	useCanManageApps: () => true,
}));

it("shows readable load errors and retries a failed tools request", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const malformed = "Malformed Orpc Error Response";
	api.tools.mockRejectedValueOnce(new Error(malformed)).mockResolvedValue({
		data: [],
		pagination: { total: 0 },
		inventoryTotal: 0,
	});
	api.reviews.mockRejectedValue(new Error(malformed));
	api.gateway.mockRejectedValue(new Error("Failed to fetch"));
	api.adapters.mockRejectedValue(new Error("Failed to fetch"));
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<AppToolsPage />
				</QueryClientProvider>,
			),
		);
		const errors = () => [...host.querySelectorAll('[data-slot="load-error"]')];
		await vi.waitFor(() => expect(errors()).toHaveLength(4));
		for (const alert of errors()) {
			expect(alert.textContent).toContain("Try again in a moment.");
			expect(alert.querySelector("button")?.textContent).toBe("Retry");
		}
		expect(host.textContent).not.toContain(malformed);
		expect(host.textContent).not.toContain("Failed to fetch");

		const toolsError = errors().find((alert) =>
			alert.textContent?.includes("Tools are unavailable"),
		);
		await act(async () => toolsError!.querySelector("button")!.click());
		await vi.waitFor(() => {
			expect(host.textContent).toContain("No direct tools configured");
			expect(errors()).toHaveLength(3);
		});
		expect(api.tools).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("keeps required-secret validation visible until a binding read succeeds", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const firstRead = Promise.withResolvers<never>();
	api.listBindings
		.mockReturnValueOnce(firstRead.promise)
		.mockResolvedValueOnce({ bindings: [] });
	api.validateBindings.mockResolvedValue({
		missing: ["storefrontToken"],
		errors: [],
	});

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<AdapterSecretsDialog
						appId="11111111-1111-4111-8111-111111111111"
						adapterId="22222222-2222-4222-8222-222222222222"
						adapterType="shopify"
						adapterLabel="Shopify"
						canManage
					/>
				</QueryClientProvider>,
			),
		);
		await act(async () => host.querySelector("button")!.click());
		const dialog = document.body.querySelector('[role="dialog"]')!;
		const slots = () => dialog.querySelector('[aria-label="Secret slots"]');
		const validation = () => dialog.querySelector('[aria-label="Validation"]');
		const readError = () => dialog.querySelector('[data-slot="load-error"]');

		await vi.waitFor(() =>
			expect(validation()?.textContent ?? "").toContain(
				"Storefront Access Token (storefrontToken) has no secret bound.",
			),
		);
		expect(slots()).toBeNull();
		expect(readError()).toBeNull();

		await act(async () => firstRead.reject(new Error("Failed to fetch")));
		await vi.waitFor(() =>
			expect(readError()?.textContent ?? "").toContain(
				"Bound secrets could not be read",
			),
		);
		expect(validation()).not.toBeNull();
		expect(slots()).toBeNull();

		await act(async () => readError()!.querySelector("button")!.click());
		await vi.waitFor(() =>
			expect(
				slots()?.querySelector(
					'[aria-label="Secret for Storefront Access Token"]',
				),
			).toBeInstanceOf(HTMLElement),
		);
		expect(api.listBindings).toHaveBeenCalledTimes(2);
		expect(readError()).toBeNull();
		expect(validation()).not.toBeNull();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
