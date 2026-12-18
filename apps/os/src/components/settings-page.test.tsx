import type { OsUserPreferences } from "@tedix/api-contract/schemas/user-settings";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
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
}));
const runtimeEntitlementsApi = vi.hoisted(() => ({ get: vi.fn() }));
const connectionsApi = vi.hoisted(() => ({ getUserConnections: vi.fn() }));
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
const webPushApi = vi.hoisted(() => ({
	getStatus: vi.fn(),
	setPreferences: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		userSettings: userSettingsApi,
		runtimeEntitlements: runtimeEntitlementsApi,
		connections: connectionsApi,
		analytics: analyticsApi,
		organizations: {
			listAllMine: vi.fn(async () => ({
				data: [],
				pagination: { total: 0, offset: 0, limit: 50, hasMore: false },
			})),
		},
		personalAgentInbound: { value: vi.fn(async () => []) },
		webPush: webPushApi,
		osWorkspaces: {
			workspaces: {
				list: vi.fn(async () => ({ items: [], truncated: false })),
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

const cleanups: Array<() => void> = [];

/** TanStack Link needs a RouterProvider; the seam takes an anchor stub. */
function StubMembersLink({
	search,
	to,
	className,
	children,
}: {
	to:
		| "/team"
		| "/admin/organization"
		| "/admin/billing"
		| "/account/connections";
	search?: { tab: "members" };
	className?: string;
	children?: ReactNode;
}) {
	return (
		<a className={className} href={search ? `${to}?tab=${search.tab}` : to}>
			{children}
		</a>
	);
}

function render(section?: "connected-agents" | "notifications"): HTMLElement {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<SettingsPage
					section={section}
					MembersLinkComponent={StubMembersLink}
				/>
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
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
		for (const fn of [
			userSettingsApi.getPreferences,
			userSettingsApi.updatePreferences,
			userSettingsApi.getContext,
			runtimeEntitlementsApi.get,
			connectionsApi.getUserConnections,
			analyticsApi.getExternalAgentValidationSlo,
			externalAgentIdentityApi.listPrincipalStatusPage,
			externalAgentIdentityApi.setPrincipalStatus,
			projectsApi.list,
			webPushApi.getStatus,
			webPushApi.setPreferences,
		]) {
			fn.mockReset();
		}
		projectsApi.list.mockResolvedValue({
			data: [],
			pagination: { offset: 0, limit: 100, total: 0, hasMore: false },
		});
		webPushApi.getStatus.mockResolvedValue({
			enabled: false,
			publicKey: null,
			preferences: { mutedProjectIds: [], mutedWorkspaceIds: [] },
		});
		userSettingsApi.getPreferences.mockResolvedValue({
			preferences: DEFAULTS,
			source: "default",
			revision: 0,
			updatedAt: null,
		});
		userSettingsApi.getContext.mockResolvedValue({
			organization: {
				id: "00000000-0000-4000-8000-000000000001",
				name: "Acme",
				slug: "acme",
				type: "organization",
				logoUrl: null,
			},
			authority: {
				authType: "user",
				role: "member",
				permissions: ["apps:read", "analytics:read", "os:read", "os:run"],
				machineScopes: [],
				crossTenantOverrideActive: false,
			},
			purpose: { access: "restricted", charter: null },
		});
		runtimeEntitlementsApi.get.mockResolvedValue({
			entitlement: null,
			modelPolicy: null,
		});
		connectionsApi.getUserConnections.mockResolvedValue({ data: [] });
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

		const container = render("notifications");
		await flush();

		const deviceRow = [
			...container.querySelectorAll('[data-slot="setting-row"]'),
		].find(
			(row) =>
				row.querySelector('[data-slot="setting-row-title"]')?.textContent ===
				"This device",
		);
		expect(
			deviceRow?.querySelector('[data-slot="setting-row-description"]')
				?.textContent,
		).toBe("Notifications are on for this browser.");
		expect(deviceRow?.querySelector("button")?.textContent).toBe(
			"Disable notifications",
		);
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

		const container = render("notifications");
		const muteSwitch = (name: string) =>
			container.querySelector<HTMLButtonElement>(
				`[role="switch"][aria-label="Mute ${name}"]`,
			);
		const showMore = () =>
			[...container.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === "Show more projects",
			);
		await flush();
		expect(muteSwitch(first.name)?.getAttribute("aria-checked")).toBe("true");
		expect(muteSwitch(last.name)).toBeNull();
		expect(showMore()).toBeDefined();

		await act(async () => showMore()!.click());
		await flush();
		expect(projectsApi.list).toHaveBeenLastCalledWith(
			{ limit: 100, offset: 100 },
			expect.anything(),
		);
		expect(showMore()).toBeUndefined();
		expect(muteSwitch(last.name)?.getAttribute("aria-checked")).toBe("false");

		await act(async () => muteSwitch(last.name)!.click());
		await flush();
		expect(webPushApi.setPreferences).toHaveBeenCalledWith({
			mutedProjectIds: [first.id, last.id],
			mutedWorkspaceIds: [],
		});
		expect(muteSwitch(first.name)?.getAttribute("aria-checked")).toBe("true");
		expect(muteSwitch(last.name)?.getAttribute("aria-checked")).toBe("true");
	});

	it.each([
		{
			status: "degraded",
			hasData: true,
			expected: ["99.5%", "24 ms", "200 checks", "198 successful"],
		},
		{
			status: "no_data",
			hasData: false,
			expected: ["No credential validations were recorded in this period."],
		},
	])(
		"shows the validation period when analytics reports $status",
		async ({ status, hasData, expected }) => {
			analyticsApi.getExternalAgentValidationSlo.mockResolvedValue({
				status,
				configured: true,
				hasData,
				availabilityPercent: hasData ? 99.5 : 0,
				avgLatencyMs: hasData ? 24 : 0,
				totalValidations: hasData ? 200 : 0,
				successfulValidations: hasData ? 198 : 0,
				inactiveValidations: hasData ? 1 : 0,
				unavailableValidations: hasData ? 1 : 0,
			});
			const container = render("connected-agents");
			await vi.waitFor(async () => {
				await flush();
				const panel = container.querySelector(
					'section[aria-labelledby="agent-validation-reliability"]',
				);
				expect(panel?.textContent).toContain("last 30 days");
				for (const text of expected) expect(panel?.textContent).toContain(text);
				if (!hasData) expect(panel?.querySelector("dl")).toBeNull();
			});
			const { from, to } =
				analyticsApi.getExternalAgentValidationSlo.mock.calls[0]?.[0];
			const start = new Date(to);
			start.setDate(start.getDate() - 30);
			expect(from).toBe(start.toISOString());
		},
	);

	it("lets an admin suspend and reactivate an agent on a later page", async () => {
		const getContext = userSettingsApi.getContext.getMockImplementation()!;
		const context = await getContext();
		userSettingsApi.getContext.mockResolvedValue({
			...context,
			authority: { ...context.authority, role: "admin" },
		});
		analyticsApi.getExternalAgentValidationSlo.mockResolvedValue({
			status: "no_data",
			configured: true,
			hasData: false,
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

		const container = render("connected-agents");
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
				expect(rowMenu("First agent")).toBeTruthy();
			},
			{ timeout: 10_000 },
		);
		expect(rowMenu("Later agent")).toBeNull();
		const more = [...container.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Load more agents",
		);
		expect(more).toBeTruthy();
		await act(async () => more!.click());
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
				const found = [
					...document.querySelectorAll<HTMLButtonElement>(
						'[role="alertdialog"] button',
					),
				].find((button) => button.textContent?.trim() === label);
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
				organizationId: context.organization.id,
				principalId: last.id,
				status: expectedStatus,
			});
		}
	});

	it("explains a lost compare-and-swap instead of silently retrying it", async () => {
		userSettingsApi.getPreferences.mockResolvedValue({
			preferences: DEFAULTS,
			source: "stored",
			revision: 3,
			updatedAt: "2026-08-17T10:00:00.000Z",
		});
		userSettingsApi.updatePreferences.mockRejectedValue({
			code: "CONFLICT",
			message: "lost",
			data: { expectedRevision: 3, currentRevision: 4 },
		});
		const container = render();
		await flush();

		const density = [...container.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Compact",
		);
		expect(density).toBeTruthy();
		await act(async () => {
			density?.click();
		});
		await flush();

		expect(userSettingsApi.updatePreferences).toHaveBeenCalledWith({
			preferences: { ...DEFAULTS, density: "compact" },
			expectedRevision: 3,
		});
		// Exactly one attempt: the losing write must not be replayed.
		expect(userSettingsApi.updatePreferences).toHaveBeenCalledTimes(1);
	});

	it("sends a second quick change with the revision the first one stored", async () => {
		userSettingsApi.getPreferences.mockResolvedValue({
			preferences: DEFAULTS,
			source: "stored",
			revision: 3,
			updatedAt: "2026-08-17T10:00:00.000Z",
		});
		let finishFirst: (value: unknown) => void = () => {};
		userSettingsApi.updatePreferences
			.mockReturnValueOnce(
				new Promise((resolve) => {
					finishFirst = resolve;
				}),
			)
			.mockResolvedValue({
				preferences: { ...DEFAULTS, density: "compact", theme: "dark" },
				source: "stored",
				revision: 5,
				updatedAt: "2026-08-17T10:00:02.000Z",
			});
		const container = render();
		await flush();
		const press = (label: string) =>
			act(async () =>
				[...container.querySelectorAll("button")]
					.find((button) => button.textContent?.trim() === label)
					?.click(),
			);
		await press("Compact");
		await press("Dark");
		expect(userSettingsApi.updatePreferences).toHaveBeenCalledTimes(1);
		await act(async () => {
			finishFirst({
				preferences: { ...DEFAULTS, density: "compact" },
				source: "stored",
				revision: 4,
				updatedAt: "2026-08-17T10:00:01.000Z",
			});
		});
		await flush();
		expect(userSettingsApi.updatePreferences).toHaveBeenLastCalledWith({
			preferences: { ...DEFAULTS, density: "compact", theme: "dark" },
			expectedRevision: 4,
		});
	});

	it("keeps custom regional values and hidden settings when saving another preference", async () => {
		const preferences = {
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
		userSettingsApi.getPreferences.mockResolvedValue({
			preferences,
			source: "stored",
			revision: 7,
			updatedAt: null,
		});
		userSettingsApi.updatePreferences.mockReturnValue(new Promise(() => {}));
		const container = render();
		await flush();
		const buttons = () => [...container.querySelectorAll("button")];
		await act(async () =>
			buttons()
				.find((button) => button.textContent?.trim() === "Compact")
				?.click(),
		);
		await flush();
		expect(userSettingsApi.updatePreferences).toHaveBeenCalledWith({
			preferences: { ...preferences, density: "compact" },
			expectedRevision: 7,
		});
	});
});
