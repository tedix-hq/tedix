import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { Toaster, toast } from "@/components/kumo/toast";
import { APP_TOOLS_PAGE_SIZE } from "@/lib/query-options/apps";
import { AdapterPriorityControl } from "./app-adapter-actions";
import { AdapterSecretsDialog } from "./app-adapter-secret-bindings";
import { AppOverviewPage } from "./app-detail";
import { ToolCreateDialog } from "./app-tool-create-dialog";
import { AppToolsPage } from "./app-tools-page";

const appId = "11111111-1111-4111-8111-111111111111";
const shopify = {
	appId,
	adapterId: "22222222-2222-4222-8222-222222222222",
	adapterLabel: "Shopify",
	canManage: true,
};

type SecretList = { data: { id: string; name: string }[] };

const api = vi.hoisted(() => ({
	detail: vi.fn(),
	health: vi.fn(),
	canManage: vi.fn(),
	tools: vi.fn(),
	deleteTool: vi.fn(),
	adapters: vi.fn(),
	updateAdapter: vi.fn(),
	gateway: vi.fn(),
	reviews: vi.fn(),
	preflight: vi.fn(),
	create: vi.fn(),
	listBindings: vi.fn(),
	validateBindings: vi.fn(),
	listAppSecrets: vi.fn(async (): Promise<SecretList> => ({ data: [] })),
	listOrgSecrets: vi.fn(async (): Promise<SecretList> => ({ data: [] })),
	getContext: vi.fn(async () => ({})),
}));
vi.mock("@/lib/api", () => ({
	osDirectReadApi: { mcpHealth: { run: api.health } },
	osApi: {
		mcpHealth: { run: api.health },
		content: { listSources: async () => ({ sources: [] }) },
		analytics: { getMetrics: async () => ({ totalSessions: 0 }) },
		appTools: {
			list: api.tools,
			delete: api.deleteTool,
			listPendingReviews: api.reviews,
			preflight: api.preflight,
			create: api.create,
		},
		apps: { list: vi.fn(), getByIdWithTools: api.detail },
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
	useParams: () => ({ appId }),
	Link: ({
		to,
		search,
		params: _params,
		...props
	}: {
		to: string;
		search?: { prompt?: string };
		params?: unknown;
	}) => (
		<a
			{...props}
			href={
				search?.prompt
					? `${to}?${new URLSearchParams({ prompt: search.prompt })}`
					: to
			}
		/>
	),
}));
vi.mock("@/lib/app-permissions", async (original) => ({
	...(await original<typeof import("@/lib/app-permissions")>()),
	useCanManageApps: api.canManage,
}));
vi.mock("@/lib/use-workspace-menu-permissions", () => ({
	useWorkspaceMenuPermissions: () => ({ canBuild: api.canManage() }),
}));

let client: QueryClient;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.canManage.mockReturnValue(true);
	api.detail.mockResolvedValue({ app: { id: appId }, tools: [] });
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => {
		toast.dismiss();
		root.unmount();
	});
	client.clear();
	host.remove();
	vi.unstubAllGlobals();
	for (const mock of Object.values(api)) mock.mockReset();
});

async function render(ui: ReactNode) {
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>{ui}</QueryClientProvider>,
		),
	);
}

function enterText(input: HTMLInputElement, value: string) {
	Object.getOwnPropertyDescriptor(
		HTMLInputElement.prototype,
		"value",
	)!.set!.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

function alertWith(container: HTMLElement, message: string) {
	return [...container.querySelectorAll('[role="alert"]')].find((alert) =>
		alert.textContent?.includes(message),
	);
}

function buttonWith(container: ParentNode, label: string) {
	return [...container.querySelectorAll("button")].find(
		(button) =>
			button.getAttribute("aria-label") === label ||
			button.textContent === label,
	);
}

it.each([true, false])(
	"shows live tools on a fresh load with manage permission %s",
	async (canManage) => {
		api.canManage.mockReturnValue(canManage);
		api.detail.mockResolvedValue({
			app: {
				id: appId,
				name: "Field Guide Library",
				slug: "docs-installed",
				metadata: {
					mcpConfig: {
						authMode: "authenticated",
						aggregateApps: [{ slug: "docs" }],
					},
				},
			},
			catalogMcp: {
				mcpEndpointNormalized: "https://docs.example/mcp",
				authTypes: ["NONE"],
			},
			tools: [],
		});
		api.health.mockResolvedValue({
			allPassed: true,
			toolCount: 3,
			inventory: {
				tools: [
					{
						name: "docs__search",
						title: "docs__Search guides",
						description: "Use this when the user wants to search docs.",
						readOnly: true,
					},
					{
						name: "docs__list_topics",
						title: "docs__list_topics",
						readOnly: true,
					},
					{ name: "docs__publish", readOnly: false },
				],
				truncated: false,
			},
		});
		api.tools.mockResolvedValue({
			data: [],
			pagination: { total: 0 },
			inventoryTotal: 0,
		});
		api.reviews.mockResolvedValue({ reviews: [], scanFailure: "timed out" });
		api.adapters.mockResolvedValue({ data: [] });
		api.gateway.mockResolvedValue({
			complete: true,
			toolCount: 0,
			toolScopes: {},
		});

		await render(<AppOverviewPage />);
		await act(async () =>
			vi.waitFor(() =>
				expect(host.textContent).toContain("Ready to use · No sign-in needed"),
			),
		);
		expect(api.health).toHaveBeenCalledTimes(1);
		expect(host.textContent).not.toMatch(/0\/0|No tools yet/);
		expect(host.textContent).toContain("Search guides");
		expect(host.textContent).toContain("List topics");
		expect(host.textContent).not.toMatch(/docs__|list_topics|Use this when/);
		expect(buttonWith(host, "Connect")).toBeUndefined();
		await act(async () => buttonWith(host, "Test connection")!.click());
		await act(async () =>
			vi.waitFor(() => expect(api.health).toHaveBeenCalledTimes(2)),
		);
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Connection works"),
		);

		await render(<AppToolsPage />);
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Ready to use · No sign-in needed"),
		);
		expect(host.textContent).not.toMatch(/docs__|list_topics|Use this when/);
		const chatLinks = [
			...host.querySelectorAll<HTMLAnchorElement>('a[href^="/chat"]'),
		];
		if (canManage) {
			const actions = ["Search guides", "List topics"];
			expect(chatLinks.map((link) => link.getAttribute("aria-label"))).toEqual(
				actions.map((action) => `Try ${action} in Chat`),
			);
			expect(
				chatLinks.map((link) => new URL(link.href).searchParams.get("prompt")),
			).toEqual(
				actions.map(
					(action) =>
						`Show me a small example of "${action}" with Field Guide Library. Only look things up and change nothing. Ask me for anything you need to know first.`,
				),
			);
		} else {
			expect(chatLinks).toHaveLength(0);
		}
		await act(async () => buttonWith(host, "Technical details")!.click());
		expect(host.textContent).toContain("docs__search");
		expect(host.textContent).toContain("docs__publish");
		expect(host.textContent).toContain("Use this when the user");
		expect(host.textContent).toContain("https://docs.example/mcp");
		expect(buttonWith(host, "Add adapter")).toBeUndefined();
		await act(async () => buttonWith(host, "Advanced")!.click());
		await vi.waitFor(() =>
			expect(buttonWith(host, "Add adapter")?.disabled).toBe(!canManage),
		);
		await vi.waitFor(() =>
			expect(
				host.textContent?.includes("Last app scan failed: timed out"),
			).toBe(canManage),
		);

		await render(null);
		client.clear();
		await render(<AppToolsPage />);
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Ready to use · No sign-in needed"),
		);
		expect(api.health).toHaveBeenCalledTimes(3);
		expect(buttonWith(host, "Add adapter")).toBeUndefined();
	},
);

async function openSecrets() {
	await render(<AdapterSecretsDialog {...shopify} adapterType="shopify" />);
	await act(async () =>
		buttonWith(host, "Manage secrets for Shopify")!.click(),
	);
	return document.querySelector<HTMLElement>('[role="dialog"]')!;
}

it("shows the server's reason when a priority save is refused", async () => {
	const reason = "Adapter not found";
	api.updateAdapter.mockRejectedValueOnce(new Error(reason));
	await render(
		<>
			<AdapterPriorityControl {...shopify} priority={0} />
			<Toaster />
		</>,
	);
	await act(async () =>
		enterText(
			host.querySelector('input[aria-label="Priority for Shopify"]')!,
			"5",
		),
	);
	await act(async () => buttonWith(host, "Save priority for Shopify")!.click());
	await vi.waitFor(() => expect(document.body.textContent).toContain(reason));
});

it("locks both safety choices while checking or saving a new tool", async () => {
	const preflight = Promise.withResolvers<{ valid: true; warnings: [] }>();
	const save = Promise.withResolvers<never>();
	api.preflight.mockReturnValueOnce(preflight.promise);
	api.create.mockReturnValueOnce(save.promise);
	await render(<ToolCreateDialog appId={appId} open onOpenChange={vi.fn()} />);
	const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
	const radios = () => [
		...dialog.querySelectorAll<HTMLElement>('[role="radio"]'),
	];
	const radioWith = (label: string) =>
		radios().find((radio) =>
			radio.closest("label")?.textContent?.includes(label),
		)!;
	await act(async () => {
		for (const label of ["Tool ID", "Title"]) {
			const input = [...dialog.querySelectorAll("label")].find(
				(element) => element.textContent === label,
			)!.control as HTMLInputElement;
			enterText(input, "example_tool");
		}
		radioWith("Changes things").click();
	});
	await act(async () => radioWith("A small change to one item").click());
	const expectSafetyLocked = (locked: boolean) => {
		expect(radioWith("Changes things")).toBeDefined();
		expect(radioWith("A small change to one item")).toBeDefined();
		for (const radio of radios()) {
			expect(radio.matches(':disabled, [aria-disabled="true"]')).toBe(locked);
		}
	};

	await act(async () => buttonWith(dialog, "Check")!.click());
	await vi.waitFor(() => expectSafetyLocked(true));
	await act(async () => preflight.resolve({ valid: true, warnings: [] }));
	await vi.waitFor(() => expectSafetyLocked(false));

	await act(async () => buttonWith(dialog, "Save")!.click());
	await vi.waitFor(() => expectSafetyLocked(true));
	await act(async () => save.reject(new Error("Save failed")));
	await vi.waitFor(() => expectSafetyLocked(false));
});

it("shows an actionable load error and recovers the tool inventory on retry", async () => {
	const malformed = "Malformed Orpc Error Response";
	api.tools.mockRejectedValueOnce(new Error(malformed)).mockResolvedValueOnce({
		data: [],
		pagination: { total: 0 },
		inventoryTotal: 0,
	});
	api.reviews.mockResolvedValue({ reviews: [] });
	api.adapters.mockResolvedValue({ data: [] });
	api.gateway.mockResolvedValue({
		complete: true,
		toolCount: 0,
		toolScopes: {},
	});
	await render(<AppToolsPage />);
	const toolsError = () => alertWith(host, "Tools are unavailable");
	await vi.waitFor(() => {
		expect(toolsError()?.textContent).toContain("Try again in a moment.");
		expect(toolsError()?.textContent).not.toContain(malformed);
	});

	await act(async () => buttonWith(toolsError()!, "Try again")!.click());
	await vi.waitFor(() =>
		expect(host.textContent).toContain("No direct tools configured"),
	);
});

it("returns to the new last page after deleting the only tool on the last page", async () => {
	const inventory = Array.from(
		{ length: APP_TOOLS_PAGE_SIZE + 1 },
		(_, index) => ({
			id: `tool-${index}`,
			title: `Tool ${index}`,
		}),
	);
	const lastTool = inventory.at(-1)!;
	api.tools.mockImplementation(async ({ offset, limit }) => ({
		data: inventory.slice(offset, offset + limit),
		pagination: { total: inventory.length },
		inventoryTotal: inventory.length,
	}));
	api.deleteTool.mockImplementation(async () => {
		inventory.pop();
	});
	api.reviews.mockResolvedValue({ reviews: [] });
	api.adapters.mockResolvedValue({ data: [] });
	api.gateway.mockResolvedValue({
		complete: true,
		toolCount: 0,
		toolScopes: {},
	});
	await render(<AppToolsPage />);
	const nextPage = () => buttonWith(host, "Next page");
	const deleteTool = () => buttonWith(host, `Delete ${lastTool.title}`);

	await vi.waitFor(() => expect(nextPage()).toBeDefined());
	await act(async () => nextPage()!.click());
	await vi.waitFor(() => expect(deleteTool()).toBeDefined());
	await act(async () => deleteTool()!.click());
	await act(async () => buttonWith(document.body, "Delete tool")!.click());

	await vi.waitFor(() =>
		expect(buttonWith(host, "Show details for Tool 0")).toBeDefined(),
	);
	expect(host.textContent).not.toContain("No direct tools configured");
});

it("keeps required-secret validation visible until a binding read succeeds", async () => {
	const firstRead = Promise.withResolvers<never>();
	api.listBindings
		.mockReturnValueOnce(firstRead.promise)
		.mockResolvedValueOnce({ bindings: [] });
	api.validateBindings.mockResolvedValue({
		missing: ["storefrontToken"],
		errors: [],
	});

	const dialog = await openSecrets();
	const warning =
		"Storefront Access Token (storefrontToken) has no secret bound.";
	const picker = () =>
		dialog.querySelector(
			'ul[aria-label="Secret slots"] [aria-label="Secret for Storefront Access Token"]',
		);
	const validation = () =>
		dialog.querySelector('ul[aria-label="Validation"]')?.textContent;
	const readError = () => alertWith(dialog, "Bound secrets could not be read");
	await vi.waitFor(() => expect(validation()).toContain(warning));
	expect(picker()).toBeNull();

	await act(async () => firstRead.reject(new Error("Failed to fetch")));
	await vi.waitFor(() => expect(readError()).toBeDefined());
	expect(validation()).toContain(warning);
	expect(picker()).toBeNull();

	await act(async () => buttonWith(readError()!, "Try again")!.click());
	await vi.waitFor(() => expect(picker()).not.toBeNull());
	expect(validation()).toContain(warning);
});

it("announces pending validation and lets validation and secret lists recover separately", async () => {
	const failure = new Error("Failed to fetch");
	const initialValidation = Promise.withResolvers<never>();
	api.listBindings.mockResolvedValue({ bindings: [] });
	api.validateBindings
		.mockReturnValueOnce(initialValidation.promise)
		.mockResolvedValueOnce({ missing: [], errors: [] });
	api.getContext.mockResolvedValueOnce({
		organization: { id: "org_test" },
	});
	api.listAppSecrets
		.mockRejectedValueOnce(failure)
		.mockResolvedValueOnce({ data: [{ id: "app-secret", name: "App token" }] });
	api.listOrgSecrets
		.mockRejectedValueOnce(failure)
		.mockResolvedValueOnce({ data: [{ id: "org-secret", name: "Org token" }] });

	const dialog = await openSecrets();
	expect(
		dialog.querySelector(
			'[role="status"][aria-label="Checking required secrets"]',
		),
	).not.toBeNull();

	await act(async () => initialValidation.reject(failure));
	const validationError = () =>
		alertWith(dialog, "Required secrets could not be checked");
	const listError = () => alertWith(dialog, "Some secrets could not be listed");
	await vi.waitFor(() => expect(validationError()).toBeDefined());
	await act(async () => buttonWith(validationError()!, "Try again")!.click());
	await vi.waitFor(() =>
		expect(dialog.textContent).toContain("All required secrets are bound."),
	);
	await act(async () => buttonWith(listError()!, "Try again")!.click());
	await vi.waitFor(() => expect(listError()).toBeUndefined());
	const picker = dialog.querySelector<HTMLElement>(
		'[aria-label="Secret for Storefront Access Token"]',
	)!;
	await act(async () => picker.click());
	const options = [...document.querySelectorAll('[role="option"]')].map(
		(option) => option.textContent?.trim(),
	);
	expect(options).toEqual(
		expect.arrayContaining(["App token", "Org token (organization)"]),
	);
});

it("distinguishes an unmapped tool from one that requires no scopes", async () => {
	const data = [
		{
			id: "blocked",
			title: "Blocked",
			enabled: true,
			scopeMappingMissing: true,
		},
		{ id: "open", title: "Open", enabled: true, requiredScopes: [] },
	];
	api.tools.mockResolvedValue({
		data,
		pagination: { total: 2 },
		inventoryTotal: 2,
	});
	api.reviews.mockResolvedValue({ reviews: [] });
	api.adapters.mockResolvedValue({ data: [] });
	api.gateway.mockResolvedValue({
		complete: true,
		toolCount: 0,
		toolScopes: {},
	});
	await render(<AppToolsPage />);
	const row = (name: string) =>
		buttonWith(host, "Show details for " + name)?.closest("tr")?.textContent;
	await vi.waitFor(() =>
		expect(row("Blocked")).toContain("can’t call this tool"),
	);
	expect(row("Blocked")).not.toContain("No permission required");
	expect(row("Open")).toContain("No permission required");
	expect(row("Open")).not.toContain("can’t call this tool");
});
