import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	get: vi.fn(),
	update: vi.fn(),
	listConfigVersions: vi.fn(),
	publishConfigVersion: vi.fn(),
	secrets: vi.fn(),
	secretDelete: vi.fn(),
	canManageSecrets: vi.fn(),
	delete: vi.fn(),
	mcpStatus: vi.fn(),
	mcpSync: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		apps: {
			getByIdWithTools: api.get,
			update: api.update,
			delete: api.delete,
			listConfigVersions: api.listConfigVersions,
			publishConfigVersion: api.publishConfigVersion,
		},
		appSecrets: { list: api.secrets, delete: api.secretDelete },
		mcpServer: { getStatus: api.mcpStatus, syncScopes: api.mcpSync },
	},
}));
vi.mock("@tanstack/react-router", async (original) => {
	const router = { subscribe: () => () => {} };
	return {
		...(await original<typeof import("@tanstack/react-router")>()),
		useParams: () => ({ appId: "11111111-1111-4111-8111-111111111111" }),
		useNavigate: () => vi.fn(),
		useRouter: () => router,
	};
});
vi.mock("@/lib/app-permissions", async (original) => ({
	...(await original<typeof import("@/lib/app-permissions")>()),
	useCanManageApps: () => true,
	useCanManageSecrets: api.canManageSecrets,
}));
vi.mock("@/components/app-gateway-membership", () => ({
	AppGatewayMembership: () => null,
}));
vi.mock("@/components/app-image-upload", () => ({
	AppImageUpload: () => null,
}));
vi.mock("@/components/app-adapter-secret-usage", () => ({
	SecretAdapterUsage: () => null,
}));
vi.mock("@/components/app-tedi-assignments", () => ({
	AppTediAssignments: () => null,
}));
vi.mock("@/components/app-effective-config", () => ({
	AppEffectiveConfig: () => null,
}));
vi.mock("@/components/app-widget-preview", () => ({
	mcpEndpointUrl: () => "https://example.com/mcp",
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));
import { toast } from "@/components/kumo/toast";
import { AppSettingsPage } from "./app-settings-page";

const APP_ID = "11111111-1111-4111-8111-111111111111";
const detail = {
	app: {
		id: APP_ID,
		name: "Sample app",
		slug: "sample-app",
		description: "Sample description",
		primaryDomain: "https://example.com",
		visibility: "private",
		logoUrl: null,
		metadata: { contentConfig: { syncInterval: "weekly" } },
	},
	tools: [],
};
const cleanups: Array<() => Promise<void>> = [];
async function mount() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	cleanups.push(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<AppSettingsPage />
			</QueryClientProvider>,
		),
	);
	return { host, client };
}
async function settles(assertion: () => void) {
	await vi.waitFor(
		async () => {
			await act(async () => {});
			assertion();
		},
		{ timeout: 2_000 },
	);
}
function input(host: HTMLElement, name: string) {
	const label = [...host.querySelectorAll("label")].find((label) =>
		label.textContent?.toLowerCase().startsWith(name.toLowerCase()),
	);
	const field =
		label && host.querySelector<HTMLInputElement>(`#${label.htmlFor}`);
	if (!field) throw new Error(`Missing field ${name}`);
	return field;
}
async function changeName(host: HTMLElement) {
	await settles(() => expect(input(host, "Name").value).toBe("Sample app"));
	await changeInput(input(host, "Name"), "Updated app");
}
async function changeInput(field: HTMLInputElement, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
function save(host: HTMLElement) {
	const button = [...host.querySelectorAll("button")].find((button) =>
		/Save changes/i.test(button.textContent ?? ""),
	);
	if (!button) throw new Error("Missing save button");
	return button;
}
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.resetAllMocks();
	api.get.mockResolvedValue(detail);
	api.listConfigVersions.mockResolvedValue([]);
	api.secrets.mockResolvedValue({ data: [] });
	api.canManageSecrets.mockReturnValue(false);
	api.update.mockResolvedValue({ success: true });
	api.mcpStatus.mockResolvedValue({
		registered: true,
		descopeResourceId: "res-1",
		scopesSynced: true,
		lastSyncedAt: "2026-10-21T10:00:00.000Z",
		scopeSyncStrategy: "descope-api",
		lastSyncError: null,
	});
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	vi.unstubAllGlobals();
});

it("shows a readable message when saving app settings fails", async () => {
	api.update.mockRejectedValue(new Error("Malformed Orpc Error Response"));
	const { host } = await mount();
	await changeName(host);
	await act(async () => save(host).click());
	await settles(() =>
		expect(toast.error).toHaveBeenCalledWith(
			"The app settings could not be saved.",
		),
	);
	expect(input(host, "Name").value).toBe("Updated app");
});

it("saves edits from both MCP scope sections in one app update", async () => {
	const mcpConfig = {
		authMode: "hybrid",
		scopeDescriptions: { "read:records": "Read records" },
		descopeResourceId: "res-1",
		capabilities: [],
		enforcePolicies: true,
	};
	api.get.mockResolvedValue({
		app: { ...detail.app, metadata: { ...detail.app.metadata, mcpConfig } },
		tools: [
			{
				id: "tool-1",
				toolId: "list_records",
				title: "List records",
				enabled: true,
			},
		],
	});

	const { host } = await mount();
	const newScope = () =>
		host.querySelector<HTMLInputElement>(
			'input[aria-label="New scope for List records"]',
		);
	await settles(() => expect(newScope()).not.toBeNull());
	await changeInput(newScope()!, "read:records");
	await act(async () =>
		host
			.querySelector<HTMLButtonElement>(
				'button[aria-label="Add scope to List records"]',
			)!
			.click(),
	);
	await changeInput(input(host, "read:records"), "Read your records");
	const saveMcp = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Save MCP Settings",
	);
	expect(saveMcp).toBeDefined();
	await act(async () => saveMcp!.click());

	await settles(() =>
		expect(api.update).toHaveBeenCalledExactlyOnceWith({
			appId: APP_ID,
			metadata: {
				...detail.app.metadata,
				mcpConfig: expect.objectContaining({
					...mcpConfig,
					toolScopes: { list_records: ["read:records"] },
					scopeDescriptions: { "read:records": "Read your records" },
				}),
			},
		}),
	);
});

it("shows the server's reason when deleting an app secret is refused", async () => {
	api.canManageSecrets.mockReturnValue(true);
	api.secrets.mockResolvedValue({
		data: [
			{
				id: "22222222-2222-4222-8222-222222222222",
				name: "API_TOKEN",
				hint: null,
				createdAt: "2026-10-21T10:00:00.000Z",
			},
		],
	});
	api.secretDelete.mockRejectedValue(new Error("Secret not found"));
	const { host } = await mount();
	const trigger = () =>
		host.querySelector<HTMLButtonElement>(
			'button[aria-label="Delete secret API_TOKEN"]',
		);
	await settles(() => expect(trigger()).not.toBeNull());
	await act(async () => trigger()!.click());
	const confirm = [
		...document.querySelectorAll<HTMLButtonElement>(
			'[role="alertdialog"] button',
		),
	].find((button) => button.textContent === "Delete secret");
	expect(confirm).toBeDefined();
	await act(async () => confirm!.click());
	await settles(() =>
		expect(toast.error).toHaveBeenCalledWith("Secret not found"),
	);
});

it("lists and publishes config versions on the same page without discarding detail edits", async () => {
	const draft = {
		id: "33333333-3333-4333-8333-333333333333",
		version: 2,
		status: "draft",
	};
	const active = {
		id: "44444444-4444-4444-8444-444444444444",
		version: 1,
		status: "published",
	};
	const published = { ...draft, status: "published" };
	api.get.mockResolvedValue({
		...detail,
		app: { ...detail.app, activeConfigVersionId: active.id },
	});
	api.listConfigVersions.mockResolvedValue([draft, active]);
	api.publishConfigVersion.mockImplementation(async () => {
		api.listConfigVersions.mockResolvedValue([published, active]);
		return published;
	});

	const { host } = await mount();
	const table = () => host.querySelector('table[aria-label="Config versions"]');
	expect(host.querySelector('[role="tablist"]')).toBeNull();
	await changeName(host);
	await settles(() => {
		expect(table()?.textContent).toContain("Version 2Draft");
		expect(table()?.textContent).toContain("Version 1PublishedActive");
	});
	const publish = table()!.querySelector<HTMLButtonElement>(
		'button[aria-label="Publish version 2"]',
	)!;
	await act(async () => publish.click());
	expect(api.publishConfigVersion).toHaveBeenCalledWith({
		appId: APP_ID,
		versionId: draft.id,
	});
	await settles(() =>
		expect(table()?.textContent).toContain("Version 2Published"),
	);
	expect(input(host, "Name").value).toBe("Updated app");
	expect(save(host).disabled).toBe(false);
	expect(api.update).not.toHaveBeenCalled();
});
