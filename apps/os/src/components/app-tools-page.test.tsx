import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { Toaster, toast } from "@/components/kumo/toast";
import { AdapterPriorityControl } from "./app-adapter-actions";
import { AdapterSecretsDialog } from "./app-adapter-secret-bindings";
import { ToolCreateDialog } from "./app-tool-create-dialog";
import { AppToolsPage } from "./app-tools-page";

const api = vi.hoisted(() => ({
	tools: vi.fn(),
	adapters: vi.fn(),
	updateAdapter: vi.fn(),
	gateway: vi.fn(),
	reviews: vi.fn(),
	preflight: vi.fn(),
	create: vi.fn(),
	listBindings: vi.fn(),
	validateBindings: vi.fn(),
	listAppSecrets: vi.fn(async () => ({ data: [] })),
	listOrgSecrets: vi.fn(async () => ({ data: [] })),
	getContext: vi.fn(async () => ({})),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		appTools: {
			list: api.tools,
			listPendingReviews: api.reviews,
			preflight: api.preflight,
			create: api.create,
		},
		apps: { list: vi.fn() },
		appAdapters: { list: api.adapters, update: api.updateAdapter },
		mcpServer: { previewToolScopes: api.gateway },
		adapterBindings: {
			listByAdapter: api.listBindings,
			validate: api.validateBindings,
		},
		appSecrets: { list: api.listAppSecrets },
		secrets: { list: api.listOrgSecrets },
		userSettings: { getContext: api.getContext },
	},
}));
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<typeof import("@tanstack/react-router")>()),
	useParams: () => ({ appId: "11111111-1111-4111-8111-111111111111" }),
}));
vi.mock("@/lib/app-permissions", () => ({
	useCanManageApps: () => true,
}));

it("shows the server's reason when a priority save is refused", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const reason = "Adapter not found";
	api.updateAdapter.mockRejectedValueOnce(new Error(reason));
	const client = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<AdapterPriorityControl
						appId="11111111-1111-4111-8111-111111111111"
						adapterId="22222222-2222-4222-8222-222222222222"
						adapterLabel="Shopify"
						canManage
						priority={0}
					/>
					<Toaster />
				</QueryClientProvider>,
			),
		);
		const input = host.querySelector("input")!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, "5");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () =>
			host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
		);

		const outlet = document.querySelector("[data-os-toast-outlet]");
		expect(
			outlet?.querySelector("[data-kumo-part='content']")?.textContent,
		).toBe(`Could not set adapter priority${reason}`);
	} finally {
		await act(async () => {
			toast.dismiss();
			root.unmount();
		});
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("locks both safety choices while checking or saving a new tool", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const preflight = Promise.withResolvers<{ valid: true; warnings: [] }>();
	const save = Promise.withResolvers<never>();
	api.preflight.mockReturnValueOnce(preflight.promise);
	api.create.mockReturnValueOnce(save.promise);
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ToolCreateDialog
						appId="11111111-1111-4111-8111-111111111111"
						open
						onOpenChange={vi.fn()}
					/>
				</QueryClientProvider>,
			),
		);
		const dialog = document.body.querySelector('[role="dialog"]')!;
		const button = (label: string) =>
			[...dialog.querySelectorAll("button")].find(
				(button) => button.textContent === label,
			)!;
		const radios = () =>
			[...dialog.querySelectorAll<HTMLElement>('[role="radiogroup"]')].map(
				(group) => [...group.querySelectorAll<HTMLElement>('[role="radio"]')],
			);
		const expectDisabled = (disabled: boolean) => {
			const groups = radios();
			expect(groups).toHaveLength(2);
			for (const group of groups) {
				expect(group.length).toBeGreaterThan(0);
				for (const radio of group) {
					expect(radio.hasAttribute("data-disabled")).toBe(disabled);
				}
			}
		};
		await act(async () => {
			const setValue = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!;
			for (const label of ["Tool ID", "Title"]) {
				const input = [...dialog.querySelectorAll("label")].find(
					(element) => element.textContent === label,
				)!.control!;
				setValue.call(input, "example_tool");
				input.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		await act(async () => radios()[0]![1]!.click());
		await act(async () => radios()[1]![0]!.click());
		expectDisabled(false);

		await act(async () => button("Check").click());
		await vi.waitFor(() => expectDisabled(true));
		await act(async () => preflight.resolve({ valid: true, warnings: [] }));
		await vi.waitFor(() => expectDisabled(false));

		await act(async () => button("Save").click());
		await vi.waitFor(() => expectDisabled(true));
		await act(async () => save.reject(new Error("Save failed")));
		await vi.waitFor(() => expectDisabled(false));
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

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

it("shows a validation skeleton and retries failed validation and secret lists", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const failure = new Error("Failed to fetch");
	const initialValidation = Promise.withResolvers<never>();
	api.listBindings.mockResolvedValue({ bindings: [] });
	api.validateBindings
		.mockReturnValueOnce(initialValidation.promise)
		.mockResolvedValueOnce({ missing: [], errors: [] });
	api.getContext.mockResolvedValueOnce({
		organization: { id: "org_test" },
	});
	api.listAppSecrets.mockRejectedValueOnce(failure);
	api.listOrgSecrets.mockRejectedValueOnce(failure);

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
		const retryButton = (title: string) =>
			[...dialog.querySelectorAll('[data-slot="load-error"]')]
				.find((alert) => alert.textContent?.includes(title))
				?.querySelector("button");

		expect(
			dialog.querySelector(
				'[data-slot="skeleton"][role="status"][aria-label="Checking required secrets"]',
			),
		).not.toBeNull();

		await act(async () => initialValidation.reject(failure));
		const validationRetry = () =>
			retryButton("Required secrets could not be checked");
		const secretListRetry = () =>
			retryButton("Some secrets could not be listed");
		await vi.waitFor(() => {
			expect(validationRetry()?.textContent).toBe("Retry");
			expect(secretListRetry()?.textContent).toBe("Retry");
			expect(api.listOrgSecrets).toHaveBeenCalledWith(
				{ organizationId: "org_test" },
				expect.anything(),
			);
		});
		const appReads = api.listAppSecrets.mock.calls.length;
		const orgReads = api.listOrgSecrets.mock.calls.length;

		await act(async () => validationRetry()!.click());
		await vi.waitFor(() =>
			expect(dialog.textContent).toContain("All required secrets are bound."),
		);
		expect(api.listAppSecrets).toHaveBeenCalledTimes(appReads);
		expect(api.listOrgSecrets).toHaveBeenCalledTimes(orgReads);

		await act(async () => secretListRetry()!.click());
		await vi.waitFor(() => {
			expect(api.listAppSecrets).toHaveBeenCalledTimes(appReads + 1);
			expect(api.listOrgSecrets).toHaveBeenCalledTimes(orgReads + 1);
			expect(dialog.querySelector('[data-slot="load-error"]')).toBeNull();
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
