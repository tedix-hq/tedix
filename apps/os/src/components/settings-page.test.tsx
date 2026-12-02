import { OS_LOGOUT_PATH } from "@/shared/session-status";
import type {
	OsUserPreferences,
	OsUserPreferencesState,
} from "@tedix/api-contract/schemas/user-settings";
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

vi.mock("@/lib/api", () => ({
	osApi: {
		userSettings: userSettingsApi,
		runtimeEntitlements: runtimeEntitlementsApi,
		connections: connectionsApi,
		organizations: {
			listAllMine: vi.fn(async () => ({
				data: [],
				pagination: { total: 0, offset: 0, limit: 50, hasMore: false },
			})),
		},
		personalAgentInbound: { value: vi.fn(async () => []) },
		webPush: {
			getStatus: vi.fn(async () => ({
				enabled: false,
				publicKey: null,
				preferences: { mutedProjectIds: [], mutedWorkspaceIds: [] },
			})),
		},
		osWorkspaces: {
			workspaces: {
				list: vi.fn(async () => ({ items: [], truncated: false })),
			},
		},
		externalAgentIdentity: { listPrincipals: vi.fn(async () => []) },
		projects: { list: vi.fn(async () => ({ data: [] })) },
	},
}));

vi.mock("@/lib/use-os-identity", () => ({
	useOsIdentity: () => ({ name: "Owner", email: "owner@example.com" }),
}));

import {
	authoritySummary,
	inferenceAdmissionLabel,
	modelPolicySummary,
	preferenceOrigin,
	SettingsPage,
	saveState,
} from "./settings-page";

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

function render(
	section?: NonNullable<Parameters<typeof SettingsPage>[0]>["section"],
): HTMLElement {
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

describe("saveState", () => {
	it("keeps pending, conflict, error and clean distinguishable", () => {
		expect(saveState({ dirty: true, isPending: true, error: null })).toBe(
			"saving",
		);
		expect(
			saveState({ dirty: true, isPending: false, error: { code: "CONFLICT" } }),
		).toBe("conflict");
		expect(
			saveState({ dirty: true, isPending: false, error: new Error("boom") }),
		).toBe("error");
		expect(saveState({ dirty: true, isPending: false, error: null })).toBe(
			"dirty",
		);
		expect(saveState({ dirty: false, isPending: false, error: null })).toBe(
			"clean",
		);
	});
});

describe("preferenceOrigin", () => {
	const base: OsUserPreferencesState = {
		preferences: DEFAULTS,
		source: "default",
		revision: 0,
		updatedAt: null,
	};

	it("never reports platform defaults as the operator's saved choice", () => {
		expect(preferenceOrigin(base)).toContain("nothing saved");
	});

	it("distinguishes an unreadable stored row from an unset one", () => {
		// source `default` at a NON-zero revision means a row exists but did not
		// parse — that is a different fact from "never saved" and must read so.
		expect(preferenceOrigin({ ...base, revision: 4 })).toContain(
			"could not be read",
		);
	});

	it("reports a real save with its timestamp", () => {
		const text = preferenceOrigin({
			...base,
			source: "stored",
			revision: 2,
			updatedAt: "2026-08-17T10:00:00.000Z",
		});
		expect(text).toContain("Saved to your Tedix profile");
		expect(text).toContain("2026");
	});

	it("names the isolated profile instead of claiming a Tedix account", () => {
		expect(preferenceOrigin(base, true)).toContain("isolated profile");
		expect(
			preferenceOrigin({ ...base, source: "stored", revision: 1 }, true),
		).toContain("isolated local profile");
	});
});

describe("inferenceAdmissionLabel", () => {
	it("separates local entitlement from provider transport", () => {
		expect(
			inferenceAdmissionLabel({
				active: true,
				localEvaluation: true,
				localInferenceEnabled: false,
			}),
		).toBe("AI replies are off in this local session");
		expect(
			inferenceAdmissionLabel({
				active: true,
				localEvaluation: true,
				localInferenceEnabled: true,
			}),
		).toBe("Paid remote AI is enabled for this local session");
	});

	it("keeps production admission and blocked states explicit", () => {
		expect(
			inferenceAdmissionLabel({
				active: true,
				localEvaluation: false,
				localInferenceEnabled: false,
			}),
		).toBe("AI is available");
		expect(
			inferenceAdmissionLabel({
				active: false,
				localEvaluation: true,
				localInferenceEnabled: true,
			}),
		).toBe("AI is blocked");
	});
});

describe("modelPolicySummary", () => {
	it("keeps the unconfigured and limited model policies distinct", () => {
		expect(modelPolicySummary(null)).toBe("Any model allowed");
		expect(
			modelPolicySummary({
				allowedModelTiers: ["balanced", "frontier"],
			}),
		).toBe("Models: balanced · frontier");
	});
});

describe("authoritySummary", () => {
	const base = {
		authType: "user" as const,
		machineScopes: [],
		crossTenantOverrideActive: false,
	};

	it("says what each assignable role allows in one plain sentence", () => {
		expect(authoritySummary({ ...base, role: "owner", permissions: [] })).toBe(
			"You can manage this organization, including billing and members.",
		);
		expect(authoritySummary({ ...base, role: "admin", permissions: [] })).toBe(
			"You can manage this organization, except billing.",
		);
		expect(authoritySummary({ ...base, role: "viewer", permissions: [] })).toBe(
			"You can view this organization's work, but you can't make changes.",
		);
	});

	it("summarizes a custom role from its granted capabilities, not its codes", () => {
		const summary = authoritySummary({
			...base,
			role: "auditor",
			permissions: ["apps:read", "team:read", "billing:read"],
		});
		expect(summary).toBe("You can view apps, view members, and view billing.");
		expect(summary).not.toContain(":");
	});

	it("describes machine and agent sign-ins without pretending a role", () => {
		expect(
			authoritySummary({
				...base,
				authType: "tedi",
				role: null,
				permissions: [],
			}),
		).toContain("agent identity");
		expect(
			authoritySummary({
				...base,
				authType: "apikey",
				role: null,
				permissions: [],
				machineScopes: ["work:read"],
			}),
		).toContain("machine sign-in");
		expect(authoritySummary({ ...base, role: null, permissions: [] })).toBe(
			"This sign-in has no permissions in this organization.",
		);
	});
});

describe("SettingsPage", () => {
	beforeEach(() => {
		for (const fn of [
			userSettingsApi.getPreferences,
			userSettingsApi.updatePreferences,
			userSettingsApi.getContext,
			runtimeEntitlementsApi.get,
			connectionsApi.getUserConnections,
		]) {
			fn.mockReset();
		}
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
				permissions: ["apps:read", "os:read", "os:run"],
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

	it("reads the durable preferences rather than browser storage", async () => {
		const container = render();
		await flush();
		expect(userSettingsApi.getPreferences).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(container.textContent).toContain(
			"nothing saved to your profile yet",
		);
	});

	it("provides a visible broker-backed sign-out action", async () => {
		const container = render();
		await flush();
		const signOut = [...container.querySelectorAll("a")].find(
			(anchor) => anchor.textContent?.trim() === "Sign out",
		);
		expect(signOut?.getAttribute("href")).toBe(OS_LOGOUT_PATH);
	});

	it("owns the complete user appearance choice", async () => {
		const container = render();
		await flush();
		const appearanceRow = [
			...container.querySelectorAll('[data-slot="setting-row"]'),
		].find((row) => row.textContent?.includes("Appearance"));
		expect(appearanceRow).not.toBeUndefined();
		for (const label of ["System", "Light", "Dark"]) {
			expect(
				[...appearanceRow!.querySelectorAll("button")].some((button) =>
					button.textContent?.includes(label),
				),
			).toBe(true);
		}
	});

	it("keeps sign out available when preferences cannot load", async () => {
		userSettingsApi.getPreferences.mockRejectedValue(
			new Error("identity mapping unavailable"),
		);
		const container = render();
		await flush();
		expect(container.textContent).toContain("Preferences could not be loaded");
		const signOut = [...container.querySelectorAll("a")].find(
			(anchor) => anchor.textContent?.trim() === "Sign out",
		);
		expect(signOut?.getAttribute("href")).toBe(OS_LOGOUT_PATH);
	});

	it("builds every deep link from the credential-resolved slug", async () => {
		const container = render("workspace");
		await flush();
		const hrefs = [...container.querySelectorAll("a")].map((a) =>
			a.getAttribute("href"),
		);
		// Organization settings and billing moved into the OS itself: internal
		// routes, never Dashboard deep links.
		expect(hrefs).toContain("/admin/organization");
		expect(hrefs).not.toContain(
			"https://app.tedix.dev/organizations/acme/settings/organization",
		);
		expect(hrefs).toContain("/admin/billing");
		expect(hrefs).not.toContain(
			"https://app.tedix.dev/organizations/acme/settings/billing",
		);
		// Connections live at the canonical personal account route; the old
		// Dashboard settings/connections deep link is gone.
		expect(hrefs).toContain("/account/connections");
		expect(hrefs).not.toContain(
			"https://app.tedix.dev/organizations/acme/settings/connections",
		);
		// Nothing may be derived from the hostname the shell was served on.
		expect(hrefs.every((href) => !href?.includes("localhost"))).toBe(true);
	});

	it("says a restricted charter is a permission boundary, not an empty one", async () => {
		const container = render("workspace");
		await flush();
		expect(container.textContent).toContain(
			"cannot read the charter. This is a permission boundary",
		);
		expect(container.textContent).not.toContain("No charter authored");
	});

	it("reports a missing AI plan as unavailable, never as healthy", async () => {
		const container = render("workspace");
		await flush();
		expect(container.textContent).toContain("No AI plan is set up");
	});

	it("explains access in plain words and keeps raw codes behind Technical details", async () => {
		const container = render("workspace");
		await flush();
		expect(container.textContent).toContain("What you can do");
		expect(container.textContent).toContain(
			"You can do everyday work and build apps here.",
		);
		// The exact codes stay out of the summary and out of the DOM until the
		// person opens Technical details.
		expect(container.textContent).not.toContain("apps:read");
		const trigger = [...container.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("Technical details"),
		);
		expect(trigger).toBeTruthy();
		await act(async () => {
			trigger?.click();
		});
		expect(container.textContent).toContain("apps:read");
		expect(container.textContent).toContain("os:run");
		const values = [...container.querySelectorAll("dd")].map(
			(value) => value.textContent,
		);
		expect(values).toContain("member");
	});

	it("writes nothing until a setting changes", async () => {
		render();
		await flush();
		expect(userSettingsApi.updatePreferences).not.toHaveBeenCalled();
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

		// Drive the save through the same control an operator uses.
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
		expect(container.textContent).toContain("Someone else saved first");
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

	it("puts a setting back when its save fails", async () => {
		userSettingsApi.getPreferences.mockResolvedValue({
			preferences: DEFAULTS,
			source: "stored",
			revision: 3,
			updatedAt: "2026-08-17T10:00:00.000Z",
		});
		userSettingsApi.updatePreferences.mockRejectedValue(new Error("offline"));
		const container = render();
		await flush();
		const compact = () =>
			[...container.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === "Compact",
			);
		await act(async () => compact()?.click());
		await flush();
		expect(container.textContent).toContain("Preferences were not saved");
		expect(compact()?.getAttribute("aria-pressed")).toBe("false");
	});

	it("keeps an earlier saved change when a later quick change fails", async () => {
		userSettingsApi.getPreferences.mockResolvedValue({
			preferences: DEFAULTS,
			source: "stored",
			revision: 3,
			updatedAt: "2026-08-17T10:00:00.000Z",
		});
		let finishFirst: (value: unknown) => void = () => {};
		let failSecond: (error: Error) => void = () => {};
		userSettingsApi.updatePreferences
			.mockReturnValueOnce(
				new Promise((resolve) => {
					finishFirst = resolve;
				}),
			)
			.mockReturnValueOnce(
				new Promise((_resolve, reject) => {
					failSecond = reject;
				}),
			);
		const container = render();
		await flush();
		const button = (label: string) =>
			[...container.querySelectorAll("button")].find(
				(entry) => entry.textContent?.trim() === label,
			);
		await act(async () => button("Compact")?.click());
		await act(async () => button("Dark")?.click());
		await act(async () => {
			finishFirst({
				preferences: { ...DEFAULTS, density: "compact" },
				source: "stored",
				revision: 4,
				updatedAt: "2026-08-17T10:00:01.000Z",
			});
		});
		await flush();
		// The second save fails only after the first one has settled on screen.
		await act(async () => failSecond(new Error("offline")));
		await flush();
		expect(container.textContent).toContain("Preferences were not saved");
		// Compact was stored; only the failed Dark change goes back.
		expect(button("Compact")?.getAttribute("aria-pressed")).toBe("true");
		expect(button("Dark")?.getAttribute("aria-pressed")).toBe("false");
	});

	it("shows loading skeletons while preferences are pending", async () => {
		userSettingsApi.getPreferences.mockReturnValue(new Promise(() => {}));
		const container = render();
		await flush();
		expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();
		expect(container.textContent).not.toContain("Save preferences");
		expect(
			container.querySelector(`a[href="${OS_LOGOUT_PATH}"]`),
		).not.toBeNull();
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
		expect(
			container.querySelector('[aria-label="Language"]')?.textContent,
		).toContain("it-IT");
		expect(
			container.querySelector('[aria-label="Time zone"]')?.textContent,
		).toContain("Pacific/Auckland");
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
		expect(container.textContent).toContain("Saving…");
	});

	it("renders workspace failures as an alert and keeps gateway instructions in a shared row", async () => {
		userSettingsApi.getContext.mockRejectedValue(
			new Error("Workspace unavailable"),
		);
		const container = render("workspace");
		await flush();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"Organization details are unavailable",
		);
		const connections = render("connected-agents");
		await flush();
		const gateway = [
			...connections.querySelectorAll('[data-slot="setting-row"]'),
		].find((row) => row.textContent?.includes("Gateway connection"));
		expect(gateway?.textContent).toContain("tedix auth status");
	});

	it("does not present stored-only model or notification controls as working settings", async () => {
		const container = render();
		await flush();
		expect(container.textContent).not.toContain("Conversational model");
		expect(container.textContent).not.toContain("Approvals awaiting you");
		expect(container.textContent).not.toContain(
			"No delivery channel reads these",
		);
	});
});
