import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ROLE_PERMISSION_GRANTS } from "@tedix/auth/rbac-definitions";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const api = vi.hoisted(() => ({
	get: vi.fn(),
	update: vi.fn(),
	listConfigVersions: vi.fn(),
	publishConfigVersion: vi.fn(),
	activateConfigVersion: vi.fn(),
	getEffectiveAppConfig: vi.fn(),
	secrets: vi.fn(),
	secretDelete: vi.fn(),
	getContext: vi.fn(),
	delete: vi.fn(),
	mcpStatus: vi.fn(),
	mcpSync: vi.fn(),
	listTedis: vi.fn(),
	listAssignments: vi.fn(),
	deleteAssignment: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		userSettings: { getContext: api.getContext },
		apps: {
			getByIdWithTools: api.get,
			update: api.update,
			delete: api.delete,
			listConfigVersions: api.listConfigVersions,
			publishConfigVersion: api.publishConfigVersion,
			activateConfigVersion: api.activateConfigVersion,
		},
		controlPlane: { getEffectiveAppConfig: api.getEffectiveAppConfig },
		appSecrets: { list: api.secrets, delete: api.secretDelete },
		mcpServer: { getStatus: api.mcpStatus, syncScopes: api.mcpSync },
		tedis: { list: api.listTedis },
		tediAppAssignments: {
			listByApp: api.listAssignments,
			delete: api.deleteAssignment,
		},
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
vi.mock("@/components/app-gateway-membership", () => ({
	AppGatewayMembership: () => null,
}));
vi.mock("@/components/app-image-upload", () => ({
	AppImageUpload: () => null,
}));
vi.mock("@/components/app-adapter-secret-usage", () => ({
	SecretAdapterUsage: () => null,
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
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

async function renderSettings() {
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<AppSettingsPage />
			</QueryClientProvider>,
		),
	);
}
function settles<T>(check: () => T) {
	return vi.waitFor(
		async () => {
			await act(async () => {});
			return check();
		},
		{ timeout: 2_000 },
	);
}
function input(name: string) {
	return [...host.querySelectorAll("input")].find(
		(field) =>
			(field.getAttribute("aria-label") ??
				field.labels?.[0]?.textContent?.trim()) === name,
	);
}
async function changeInput(name: string, value: string) {
	const field = await settles(() => {
		const field = input(name);
		if (!field) throw new Error(`Missing field: ${name}`);
		return field;
	});
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
async function clickButton(name: string, scope = "button") {
	const button = await settles(() => {
		const button = [
			...document.querySelectorAll<HTMLButtonElement>(scope),
		].find(
			(button) =>
				(button.getAttribute("aria-label") ?? button.textContent?.trim()) ===
				name,
		);
		if (!button || button.disabled)
			throw new Error(`Unavailable button: ${name}`);
		return button;
	});
	await act(async () => button.click());
}
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.resetAllMocks();
	api.get.mockResolvedValue(detail);
	api.listConfigVersions.mockResolvedValue([]);
	api.getEffectiveAppConfig.mockResolvedValue({
		config: {},
		activeConfigVersionId: null,
		activeConfigVersionNumber: null,
	});
	api.secrets.mockResolvedValue({ data: [] });
	api.listTedis.mockResolvedValue({ data: [] });
	api.listAssignments.mockResolvedValue({ data: [] });
	api.update.mockResolvedValue({ success: true });
	api.mcpStatus.mockResolvedValue({
		registered: true,
		descopeResourceId: "res-1",
		scopesSynced: true,
		lastSyncedAt: "2026-10-21T10:00:00.000Z",
		scopeSyncStrategy: "descope-api",
		lastSyncError: null,
	});
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	host.remove();
	vi.unstubAllGlobals();
});

describe.each(["owner", "admin"] as const)("%s app settings", (role) => {
	beforeEach(() => {
		api.getContext.mockResolvedValue({
			authority: { role, permissions: ROLE_PERMISSION_GRANTS[role] },
		});
	});

	it("shows a readable message when saving app settings fails", async () => {
		api.update.mockRejectedValue(new Error("Malformed Orpc Error Response"));
		await renderSettings();
		await changeInput("Name", "Updated app");
		await clickButton("Save changes");
		await settles(() =>
			expect(toast.error).toHaveBeenCalledWith(
				"The app settings could not be saved.",
			),
		);
		expect(input("Name")?.value).toBe("Updated app");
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

		await renderSettings();
		await changeInput("New permission for List records", "read:records");
		await clickButton("Add permission to List records");
		await changeInput("read:records", "Read your records");
		await clickButton("Save access settings");

		await settles(() =>
			expect(api.update).toHaveBeenCalledExactlyOnceWith({
				appId: APP_ID,
				metadata: {
					...detail.app.metadata,
					mcpConfig: expect.objectContaining({
						authMode: "hybrid",
						enforcePolicies: true,
						toolScopes: { list_records: ["read:records"] },
						scopeDescriptions: { "read:records": "Read your records" },
					}),
				},
			}),
		);
	});

	it("shows the server's reason when deleting an app secret is refused", async () => {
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
		await renderSettings();
		await clickButton("Delete secret API_TOKEN");
		await clickButton("Delete secret", '[role="alertdialog"] button');
		await settles(() =>
			expect(toast.error).toHaveBeenCalledWith("Secret not found"),
		);
	});

	it("publishes a config version without discarding unsaved detail edits", async () => {
		const draft = {
			id: "33333333-3333-4333-8333-333333333333",
			version: 2,
			status: "draft",
		};
		const published = { ...draft, status: "published" };
		api.listConfigVersions.mockResolvedValue([draft]);
		api.publishConfigVersion.mockImplementation(async () => {
			api.listConfigVersions.mockResolvedValue([published]);
			return published;
		});

		await renderSettings();
		await changeInput("Name", "Updated app");
		await clickButton(
			"Publish version 2",
			'table[aria-label="Saved versions"] button',
		);
		expect(api.publishConfigVersion).toHaveBeenCalledWith({
			appId: APP_ID,
			versionId: draft.id,
		});
		await settles(() =>
			expect(
				host.querySelector('table[aria-label="Saved versions"]')?.textContent,
			).toContain("Published"),
		);
		expect(input("Name")?.value).toBe("Updated app");
		expect(api.update).not.toHaveBeenCalled();
	});

	it("refreshes the displayed effective configuration after activating a version", async () => {
		const published = {
			id: "33333333-3333-4333-8333-333333333333",
			version: 2,
			status: "published",
			config: { theme: "dark" },
		};
		api.listConfigVersions.mockResolvedValue([published]);
		api.getEffectiveAppConfig.mockResolvedValue({
			config: { theme: "light" },
			activeConfigVersionId: null,
			activeConfigVersionNumber: null,
		});
		api.activateConfigVersion.mockImplementation(async () => {
			api.get.mockResolvedValue({
				...detail,
				app: { ...detail.app, activeConfigVersionId: published.id },
			});
			api.getEffectiveAppConfig.mockResolvedValue({
				config: published.config,
				activeConfigVersionId: published.id,
				activeConfigVersionNumber: published.version,
			});
			return published;
		});

		await renderSettings();
		const effectiveConfig = () =>
			host.querySelector("#app-settings-effective-config")?.textContent;
		await settles(() => expect(effectiveConfig()).toContain('"light"'));
		await clickButton("Use version 2");
		await settles(() => {
			expect(effectiveConfig()).toContain("overrides from version 2");
			expect(effectiveConfig()).toContain('"dark"');
		});
	});

	it("restores the assignment and keeps other unassign actions disabled while deletion is pending", async () => {
		const tedis = [
			{ id: "tedi-1", name: "Scout" },
			{ id: "tedi-2", name: "Guide" },
		];
		api.listTedis.mockResolvedValue({ data: tedis });
		api.listAssignments.mockResolvedValue({
			data: tedis.map(({ id }) => ({
				id: `assignment-${id}`,
				tediId: id,
				role: "operator",
				createdAt: "2026-10-21T10:00:00.000Z",
			})),
		});
		const deletion = Promise.withResolvers<void>();
		api.deleteAssignment.mockReturnValue(deletion.promise);

		await renderSettings();
		await clickButton("Unassign Scout");
		await clickButton("Unassign tedi", '[role="alertdialog"] button');
		expect(api.deleteAssignment).toHaveBeenCalledExactlyOnceWith({
			assignmentId: "assignment-tedi-1",
		});
		await settles(() => {
			expect(host.querySelector('[aria-label="Unassign Scout"]')).toBeNull();
			const guide = host.querySelector<HTMLButtonElement>(
				'[aria-label="Unassign Guide"]',
			);
			expect(guide?.disabled).toBe(true);
		});

		await act(async () => deletion.reject(new Error("Unassign refused")));
		await settles(() => {
			expect(toast.error).toHaveBeenCalledWith("Failed to unassign tedi");
			const scout = host.querySelector<HTMLButtonElement>(
				'[aria-label="Unassign Scout"]',
			);
			expect(scout?.disabled).toBe(false);
		});
	});
});
