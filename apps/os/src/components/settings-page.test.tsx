import type { OsUserPreferences } from "@tedix/api-contract/schemas/user-settings";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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

const userSettingsApi = vi.hoisted(() => ({
	getPreferences: vi.fn(),
	updatePreferences: vi.fn(),
	getContext: vi.fn(),
	getAwayCover: vi.fn(async () => ({
		away: null,
		covering: [],
		teammates: [],
	})),
}));
const analyticsApi = vi.hoisted(() => ({
	getExternalAgentValidationSlo: vi.fn(),
}));
const externalAgentIdentityApi = vi.hoisted(() => ({
	listPrincipals: vi.fn(async () => []),
	listPrincipalStatusPage: vi.fn(),
	listReputationContexts: vi.fn(async () => []),
	getContextualReputation: vi.fn(),
	setPrincipalStatus: vi.fn(),
	disablePrincipal: vi.fn(),
	listSessions: vi.fn(async () => ({ items: [] })),
}));
const projectsApi = vi.hoisted(() => ({ list: vi.fn() }));
const listWorkspaces = vi.hoisted(() => vi.fn());
const webPushApi = vi.hoisted(() => ({
	getStatus: vi.fn(),
	setPreferences: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		userSettings: userSettingsApi,
		analytics: analyticsApi,
		webPush: webPushApi,
		workspaceUnread: {
			resourceNews: async () => ({ choice: "default", getsUpdates: true }),
			setResourceNews: vi.fn(),
		},
		browserSignIns: { list: async () => ({ data: [] }) },
		osWorkspaces: {
			workspaces: {
				list: listWorkspaces,
			},
		},
		externalAgentIdentity: externalAgentIdentityApi,
		dispatcherHealth: { list: vi.fn(async () => ({ data: [] })) },
		projects: projectsApi,
	},
}));

vi.mock("@/lib/use-os-identity", () => ({
	useOsIdentity: () => ({ name: "Owner", email: "owner@example.com" }),
}));

import { SettingsPage } from "./settings-page";
import { SettingsPreferencesPage } from "./settings-preferences-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const DEFAULTS: OsUserPreferences = {
	theme: "system",
	density: "comfortable",
	locale: null,
	timezone: null,
	accessibility: { motion: "system", contrast: "system" },
	notifications: { approvals: true, runFailures: true, budgetAlerts: true },
	conversationModelRef: null,
};

const organization = {
	id: "00000000-0000-4000-8000-000000000001",
	name: "Acme",
	slug: "acme",
	type: "organization",
	logoUrl: null,
};
const cleanups: Array<() => void> = [];

async function render(
	section?: "connected-agents" | "models" | "notifications" | "routing",
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				{section ? (
					<SettingsPage section={section} />
				) : (
					<SettingsPreferencesPage />
				)}
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		client.clear();
		container.remove();
	});
	await flush();
	return container;
}

function button(container: ParentNode, label: string) {
	return [...container.querySelectorAll("button")].find(
		(button) => button.textContent?.trim() === label,
	);
}

function choice(container: ParentNode, label: string) {
	return [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find(
		(radio) => radio.closest("label")?.textContent?.trim() === label,
	);
}

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 6; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

describe("SettingsPage", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		projectsApi.list.mockResolvedValue({
			data: [],
			pagination: { offset: 0, limit: 100, total: 0, hasMore: false },
		});
		listWorkspaces.mockResolvedValue({ items: [], truncated: false });
		webPushApi.getStatus.mockResolvedValue({
			enabled: true,
			publicKey: "key",
			preferences: { mutedProjectIds: [], mutedWorkspaceIds: [] },
		});
		userSettingsApi.getPreferences.mockResolvedValue({
			preferences: DEFAULTS,
			source: "default",
			revision: 0,
			updatedAt: null,
		});
		userSettingsApi.getContext.mockResolvedValue({
			organization,
			authority: {
				authType: "user",
				role: "member",
				permissions: ["apps:read", "analytics:read", "os:read", "os:run"],
				machineScopes: [],
				crossTenantOverrideActive: false,
			},
			purpose: { access: "restricted", charter: null },
		});
		externalAgentIdentityApi.listPrincipalStatusPage.mockResolvedValue({
			items: [],
			nextAfterKey: null,
		});
		analyticsApi.getExternalAgentValidationSlo.mockResolvedValue({
			status: "no_data",
			configured: true,
			hasData: false,
		});
	});

	afterEach(() => {
		while (cleanups.length > 0) cleanups.pop()?.();
	});

	it("shows that notifications are on next to the disable button for a subscribed browser", async () => {
		vi.stubGlobal("PushManager", class {});
		vi.stubGlobal("Notification", class {});
		Object.defineProperty(navigator, "serviceWorker", {
			configurable: true,
			value: {
				getRegistration: async () => ({
					pushManager: { getSubscription: async () => ({}) },
				}),
			},
		});
		cleanups.push(() => {
			Reflect.deleteProperty(navigator, "serviceWorker");
			vi.unstubAllGlobals();
		});

		const container = await render("notifications");
		expect(container.textContent).toContain(
			"Notifications are on for this browser.",
		);
		expect(button(container, "Disable notifications")).toBeDefined();
	});

	it("shows only controls that work while push has no keys", async () => {
		webPushApi.getStatus.mockResolvedValue({
			enabled: false,
			publicKey: null,
			preferences: { mutedProjectIds: [], mutedWorkspaceIds: [] },
		});
		listWorkspaces.mockResolvedValue({
			items: [{ id: organization.id, name: "Launch" }],
			truncated: false,
		});
		vi.stubGlobal("tedixShell", { appearance: async () => {} });
		cleanups.push(() => vi.unstubAllGlobals());

		const container = await render("notifications");
		expect(
			[...container.querySelectorAll("button")].map(
				(control) =>
					control.getAttribute("aria-label") ?? control.textContent?.trim(),
			),
		).toEqual(["Comments on followed tasks", "Muted · 0", "Mute Launch"]);
		expect(
			container.querySelector('[role="switch"][aria-label="Mute Launch"]'),
		).not.toBeNull();
		expect(
			container.querySelector('a[href="/account/settings/this-mac"]'),
		).not.toBeNull();
		expect(projectsApi.list).not.toHaveBeenCalled();
	});

	it("keeps Inbox comment preferences available in the local installation without push", async () => {
		vi.stubGlobal("__LOCAL_DEMO_ENABLED__", true);
		cleanups.push(() => vi.unstubAllGlobals());

		const container = await render("notifications");
		expect(
			container.querySelector(
				'[role="switch"][aria-label="Comments on followed tasks"]',
			),
		).not.toBeNull();
		expect(container.textContent).toContain(
			"Push notifications are unavailable on this Mac.",
		);
		expect(webPushApi.getStatus).not.toHaveBeenCalled();
	});

	it("loads and mutes the 101st project without losing the first page", async () => {
		const projects = Array.from({ length: 101 }, (_, index) => ({
			id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
			name: `Project ${index + 1}`,
		}));
		const first = projects[0]!;
		const last = projects[100]!;
		let mutedProjectIds = [first.id];
		projectsApi.list.mockImplementation(async ({ limit, offset }) => ({
			data: projects.slice(offset, offset + limit),
			pagination: {
				limit,
				offset,
				total: projects.length,
				hasMore: offset + limit < projects.length,
			},
		}));
		webPushApi.getStatus.mockImplementation(async () => ({
			enabled: true,
			publicKey: null,
			preferences: { mutedProjectIds, mutedWorkspaceIds: [] },
		}));
		webPushApi.setPreferences.mockImplementation(async (preferences) => {
			mutedProjectIds = preferences.mutedProjectIds;
			return preferences;
		});

		const container = await render("notifications");
		const muteSwitch = (name: string) =>
			container.querySelector<HTMLButtonElement>(
				`[role="switch"][aria-label="Mute ${name}"]`,
			);
		await act(async () => button(container, "Load more projects")!.click());
		await flush();
		expect(button(container, "Load more projects")).toBeUndefined();
		expect(muteSwitch(last.name)).toBeNull();
		const search = container.querySelector<HTMLInputElement>(
			'input[aria-label="Find projects"]',
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(search, "Project 1");
			search.dispatchEvent(new Event("input", { bubbles: true }));
		});
		// "Project 1" also matches 10 to 19 and 100, so the last one is further down.
		while (!muteSwitch(last.name))
			await act(async () =>
				[...container.querySelectorAll("button")]
					.find((control) =>
						control.textContent?.startsWith("Show more projects"),
					)!
					.click(),
			);

		await act(async () => muteSwitch(last.name)!.click());
		await flush();
		expect(webPushApi.setPreferences).toHaveBeenCalledWith({
			mutedProjectIds: [first.id, last.id],
		});
		expect(muteSwitch(first.name)?.getAttribute("aria-checked")).toBe("true");
		expect(muteSwitch(last.name)?.getAttribute("aria-checked")).toBe("true");
	});

	it.each(["routing", "models", "connected-agents"] as const)(
		"shows a load error with Retry on %s when the organization fails to load",
		async (section) => {
			userSettingsApi.getContext.mockRejectedValueOnce(new Error("boom"));
			const container = await render(section);
			await vi.waitFor(async () => {
				await flush();
				expect(container.textContent).toContain(
					"Organization settings couldn't be loaded",
				);
			});
			expect(container.textContent).not.toContain("sample organization");
			act(() => button(container, "Try again")?.click());
			await vi.waitFor(async () => {
				await flush();
				expect(container.textContent).not.toContain(
					"Organization settings couldn't be loaded",
				);
			});
			expect(userSettingsApi.getContext).toHaveBeenCalledTimes(2);
		},
	);

	it.each([
		{
			status: "degraded",
			hasData: true,
			expected: "99.5%",
		},
		{
			status: "no_data",
			hasData: false,
			expected: "No credential validations were recorded in this period.",
		},
	])(
		"shows validation results when analytics reports $status",
		async ({ status, hasData, expected }) => {
			analyticsApi.getExternalAgentValidationSlo.mockResolvedValue({
				status,
				configured: true,
				hasData,
				availabilityPercent: 99.5,
				avgLatencyMs: 24,
				totalValidations: 200,
				successfulValidations: 198,
				inactiveValidations: 1,
				unavailableValidations: 1,
			});
			const container = await render("connected-agents");
			await vi.waitFor(async () => {
				await flush();
				expect(container.textContent).toContain(expected);
			});
		},
	);

	it("lets an admin suspend and reactivate an agent on a later page", async () => {
		const context = await userSettingsApi.getContext();
		userSettingsApi.getContext.mockResolvedValue({
			...context,
			authority: { ...context.authority, role: "admin" },
		});
		const first = { id: "first", key: "agent-100", displayName: "First agent" };
		const last = { id: "last", key: "agent-101", displayName: "Later agent" };
		let status = "active";
		externalAgentIdentityApi.listPrincipalStatusPage.mockImplementation(
			async ({ afterKey }) =>
				afterKey === first.key
					? { items: [{ ...last, status }], nextAfterKey: null }
					: {
							items: [{ ...first, status: "active" }],
							nextAfterKey: first.key,
						},
		);
		externalAgentIdentityApi.setPrincipalStatus.mockImplementation(
			async (input) => {
				status = input.status;
				return { ...last, status };
			},
		);

		const container = await render("connected-agents");
		const rowMenu = (name: string) =>
			container.querySelector<HTMLButtonElement>(
				`button[aria-label="Actions for ${name}"]`,
			);
		const menuItem = (label: string) =>
			[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
				(item) => item.textContent?.trim() === label,
			);
		// A cold first render of this page in a fresh worker can take ~900 ms
		// on a busy Mac, past vitest's 1 s waitFor default.
		await vi.waitFor(
			async () => {
				await flush();
				expect(button(container, "Load more agents")).toBeDefined();
			},
			{ timeout: 10_000 },
		);
		expect(rowMenu("Later agent")).toBeNull();
		await act(async () => button(container, "Load more agents")!.click());
		await vi.waitFor(async () => {
			await flush();
			expect(rowMenu("Later agent")).toBeTruthy();
		});
		expect(rowMenu("First agent")).toBeTruthy();

		for (const [label, expectedStatus, badge] of [
			["Suspend", "suspended", "Suspended"],
			["Reactivate", "active", "Active"],
		] as const) {
			await act(async () => rowMenu("Later agent")!.click());
			const item = await vi.waitFor(() => {
				const found = menuItem(label);
				expect(found).toBeTruthy();
				return found!;
			});
			await act(async () => item.click());
			const confirm = await vi.waitFor(() => {
				const dialog = document.querySelector('[role="alertdialog"]');
				const found = dialog && button(dialog, label);
				expect(found).toBeTruthy();
				return found!;
			});
			await act(async () => confirm.click());
			await vi.waitFor(async () => {
				await flush();
				expect(
					rowMenu("Later agent")?.closest("tr, li")?.textContent,
				).toContain(badge);
			});
			expect(
				externalAgentIdentityApi.setPrincipalStatus.mock.lastCall?.[0],
			).toEqual({
				organizationId: organization.id,
				principalId: last.id,
				status: expectedStatus,
			});
		}
	});

	it("loads three independent defaults for the current member and organization and restores inheritance", async () => {
		let scope = { userId: "pine", organizationId: "first" };
		const rows = new Map<string, OsUserPreferences>();
		const state = () => ({
			scope,
			preferences: rows.get(JSON.stringify(scope)) ?? DEFAULTS,
			revision: 0,
			source: "stored",
			updatedAt: null,
		});
		userSettingsApi.getPreferences.mockImplementation(state);
		userSettingsApi.updatePreferences.mockImplementation(
			({ preferences, expectedScope }) => {
				expect(expectedScope).toEqual(scope);
				rows.set(JSON.stringify(scope), preferences);
				return state();
			},
		);
		const choices = [
			"Ask for changes",
			"Start eligible tasks",
			"Automatic when allowed",
		];
		const customize = "Customize organization defaults for your account";
		async function renderDefaults(inherited: boolean) {
			const page = await render();
			await vi.waitFor(() => {
				expect(button(page, inherited ? customize : choices[0]!)).toBeDefined();
			});
			if (inherited) await act(async () => button(page, customize)!.click());
			return page;
		}
		const first = await renderDefaults(true);
		for (const choice of choices) {
			await act(async () => button(first, choice)!.click());
			await flush();
		}
		expect(state().preferences.autonomy).toEqual({
			routineChat: true,
			backgroundWork: true,
			privateLearning: true,
		});
		for (const userId of ["birch", "pine"]) {
			for (const organizationId of ["second", "first"]) {
				scope = { userId, organizationId };
				const enabled = userId === "pine" && organizationId === "first";
				const reloaded = await renderDefaults(!enabled);
				for (const choice of choices) {
					expect(button(reloaded, choice)?.getAttribute("aria-pressed")).toBe(
						String(enabled),
					);
				}
				if (enabled) {
					for (const reset of [...reloaded.querySelectorAll("button")].filter(
						(b) => b.textContent === "Inherit",
					)) {
						await act(async () => reset.click());
						await flush();
					}
				}
			}
		}
		expect(rows.size).toBe(1);
		expect(state().preferences.autonomy).toBeUndefined();
	});

	it("shows the conflict and loads the winning preferences without retrying the save", async () => {
		const stored = {
			preferences: DEFAULTS,
			source: "stored",
			revision: 3,
			updatedAt: null,
		};
		userSettingsApi.getPreferences.mockResolvedValue(stored);
		userSettingsApi.updatePreferences.mockRejectedValue({
			code: "CONFLICT",
			message: "lost",
			data: { expectedRevision: 3, currentRevision: 4 },
		});
		const container = await render();
		userSettingsApi.getPreferences.mockResolvedValue({
			...stored,
			preferences: { ...DEFAULTS, theme: "light" },
			revision: 4,
		});
		await act(async () => choice(container, "Compact")!.click());
		await flush();

		expect(container.textContent).toContain("Someone else saved first");
		expect(choice(container, "Light")?.getAttribute("aria-checked")).toBe(
			"true",
		);
		expect(choice(container, "Compact")?.getAttribute("aria-checked")).toBe(
			"false",
		);
		expect(userSettingsApi.updatePreferences).toHaveBeenCalledTimes(1);
	});

	it("queues quick saves without overwriting custom regional values or hidden settings", async () => {
		const preferences: OsUserPreferences = {
			...DEFAULTS,
			locale: "it-IT",
			timezone: "Pacific/Auckland",
			conversationModelRef: "sample-model",
			notifications: {
				approvals: false,
				runFailures: true,
				budgetAlerts: false,
			},
		};
		const stored = {
			preferences,
			source: "stored",
			revision: 3,
			updatedAt: null,
		};
		const compact = {
			...preferences,
			density: "compact",
		} satisfies OsUserPreferences;
		const dark = { ...compact, theme: "dark" } satisfies OsUserPreferences;
		const firstSave = Promise.withResolvers<typeof stored>();
		userSettingsApi.getPreferences.mockResolvedValue(stored);
		userSettingsApi.updatePreferences
			.mockReturnValueOnce(firstSave.promise)
			.mockResolvedValue({ ...stored, preferences: dark, revision: 5 });
		const container = await render();

		await act(async () => choice(container, "Compact")!.click());
		await act(async () => choice(container, "Dark")!.click());
		expect(userSettingsApi.updatePreferences.mock.calls).toEqual([
			[{ preferences: compact, expectedRevision: 3 }],
		]);
		await act(async () => {
			firstSave.resolve({ ...stored, preferences: compact, revision: 4 });
		});
		await flush();
		expect(userSettingsApi.updatePreferences).toHaveBeenLastCalledWith({
			preferences: dark,
			expectedRevision: 4,
		});
	});
});
