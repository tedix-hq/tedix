import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { UserConnection } from "@tedix/api-contract/schemas/connections";
import { osQuery } from "@/lib/os-query-options";
import { connectionProvidersQueryOptions } from "@/lib/query-options/connections";
import { TediAppAssignmentSettings } from "./tedi-settings-app-assignments";
import { TediConnectionsSection } from "./tedi-settings-connections";
import { TediCredentialSettings } from "./tedi-settings-credentials";
import { ToolPolicySettingsForm } from "./tedi-tool-policy-form";
import { ToolPolicySchema } from "@tedix/api-contract/schemas/tedi-config";

const { listApps, listAssignments, createAssignment, listSecrets } = vi.hoisted(
	() => ({
		listApps: vi.fn(),
		listAssignments: vi.fn(),
		createAssignment: vi.fn(),
		listSecrets: vi.fn(),
	}),
);

vi.mock("@/lib/api", () => ({
	osApi: {
		apps: { list: listApps },
		tedis: { list: vi.fn() },
		tediSecrets: { list: listSecrets },
		connections: { listProviders: vi.fn(), getTediConnections: vi.fn() },
		tediAppAssignments: {
			listByTedi: listAssignments,
			create: createAssignment,
		},
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function renderForm(element: ReactNode) {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	cleanups.push(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	await act(async () => root.render(element));
	return container;
}

function inputFor(container: HTMLElement, label: string) {
	const element = Array.from(container.querySelectorAll("label")).find((el) =>
		el.textContent?.startsWith(label),
	);
	return document.getElementById(element!.htmlFor) as HTMLInputElement;
}

async function submit(container: HTMLElement) {
	await act(async () => {
		container
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
}

it("retries a failed credentials read before showing the empty state", async () => {
	listSecrets
		.mockRejectedValueOnce(new Error("Unavailable"))
		.mockResolvedValueOnce({ data: [] });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = await renderForm(
		<QueryClientProvider client={client}>
			<TediCredentialSettings
				tediId="tedi-1"
				canReadSecrets
				canManageSecrets={false}
			/>
		</QueryClientProvider>,
	);
	const retry = await vi.waitUntil(() =>
		container.querySelector<HTMLButtonElement>(
			'[role="alert"] button[aria-busy]',
		),
	);
	expect(container.textContent).not.toContain("No credentials yet");
	await act(async () => retry.click());
	await vi.waitFor(() =>
		expect(container.textContent).toContain("No credentials yet"),
	);
	expect(listSecrets).toHaveBeenCalledTimes(2);
});

it("assigns the 101st installed app and shows its name in the assignment list", async () => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const appId = "00000000-0000-4000-8000-000000000101";
	const appName = "App 101";
	const apps = Array.from({ length: 100 }, (_, index) => ({
		id: `app-${index + 1}`,
		name: `App ${index + 1}`,
	}));
	apps.push({ id: appId, name: appName });
	listApps.mockImplementation(async ({ offset = 0, limit = 100 }) => ({
		data: apps.slice(offset, offset + limit),
		pagination: { offset, limit, hasMore: offset + limit < apps.length },
	}));
	listAssignments.mockResolvedValue({ data: [] });
	createAssignment.mockImplementation(async (input) => {
		listAssignments.mockResolvedValue({
			data: [{ id: "assignment-1", ...input }],
		});
		return { aihClientSync: { status: "synced" } };
	});
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	const container = await renderForm(
		<QueryClientProvider client={client}>
			<TediAppAssignmentSettings tediId={tediId} canManage />
		</QueryClientProvider>,
	);

	const trigger = inputFor(container, "App to assign");
	await act(async () => {
		trigger.dispatchEvent(
			new MouseEvent("mousedown", { bubbles: true, button: 0 }),
		);
		trigger.click();
	});
	const findAppOption = () =>
		Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
			(option) => option.textContent === appName,
		);
	await vi.waitFor(() => expect(findAppOption()).toBeDefined());
	await act(async () => findAppOption()!.click());
	await submit(container);

	expect(createAssignment).toHaveBeenCalledWith({
		tediId,
		appId,
		role: "operator",
	});
	const assignments = container.querySelector('[aria-label="App assignments"]');
	await vi.waitFor(() => expect(assignments?.textContent).toContain(appName));
});

it("saves a changed tool mode and keeps untouched settings as stored", async () => {
	const policy = ToolPolicySchema.parse({
		runtimeTools: ["web_search"],
		browserEgress: {
			allowedHostnames: ["example.com"],
			presets: ["tedix-console-sign-in"],
		},
		browserSession: { mode: "persistent", keepAliveMs: 120_000 },
	});
	const onSave = vi.fn();
	const container = await renderForm(
		<ToolPolicySettingsForm
			policy={policy}
			disabled={false}
			canManageEgress={false}
			onSave={onSave}
		/>,
	);
	const trigger = inputFor(container, "Shell commands");
	await act(async () => {
		trigger.dispatchEvent(
			new MouseEvent("mousedown", { bubbles: true, button: 0 }),
		);
		trigger.click();
	});
	const option = Array.from(
		document.querySelectorAll<HTMLElement>('[role="option"]'),
	).find((element) => element.textContent === "Always asks a person first")!;
	await act(async () => option.click());
	await submit(container);
	expect(onSave).toHaveBeenCalledExactlyOnceWith({
		...policy,
		bash: "always-approve",
	});
});

it("labels each provider's API key action according to whether a key is stored", async () => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity } },
	});
	const providers = [
		{ appId: "atlas", name: "Atlas" },
		{ appId: "beacon", name: "Beacon" },
		{ appId: "compass", name: "Compass" },
	];
	client.setQueryData(connectionProvidersQueryOptions().queryKey, {
		data: providers.map((provider) => ({
			...provider,
			connectionType: "api_key" as const,
			description: null,
			enabled: true,
			availableScopes: [],
			logoUrl: null,
			registrationMode: null,
			tokenScope: "tenant" as const,
			supportedScopes: ["tenant" as const],
			recommendedScope: "tenant" as const,
			accountMode: "single" as const,
			availableAccountModes: ["single" as const],
			referencedByOrg: true,
		})),
	});
	const storedKeys = [
		{ appId: "atlas", providerName: "Atlas", status: "connected" },
		{ appId: "beacon", providerName: "Beacon", status: "reconnect_needed" },
	] satisfies Pick<UserConnection, "appId" | "providerName" | "status">[];
	client.setQueryData(
		osQuery.connections.getTediConnections.queryOptions({ input: { tediId } })
			.queryKey,
		{
			data: storedKeys.map((key) => ({
				...key,
				connectedAt: null,
				tokenExpiresAt: null,
				scopes: [],
				tokenScope: "tenant" as const,
			})),
		},
	);

	const container = await renderForm(
		<QueryClientProvider client={client}>
			<TediConnectionsSection tediId={tediId} canManage />
		</QueryClientProvider>,
	);
	function expectAction(name: string, action: RegExp) {
		const button = container.querySelector(`button[aria-label*="${name}"]`);
		expect(button?.getAttribute("aria-label")).toMatch(action);
		expect(button?.textContent).toMatch(action);
	}
	expectAction("Atlas", /\breplace\b/i);
	expectAction("Beacon", /\breplace\b/i);
	expectAction("Compass", /\badd\b/i);
});
