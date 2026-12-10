import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
const state = vi.hoisted(() => ({
	viewer: {
		role: "member",
		permissions: [] as string[],
	},
}));
vi.mock("@tanstack/react-router", () => ({
	useRouter: () => ({ subscribe: () => () => {} }),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority: state.viewer } }),
}));
import { resolveOsShellRouteContext } from "@/lib/os-shell-navigation";
import { OsSettingsFrame, settingsGroups } from "./os-settings-frame";

afterEach(() => {
	state.viewer.role = "member";
	state.viewer.permissions = [];
	vi.unstubAllGlobals();
});

function render(pathname: string) {
	return new DOMParser().parseFromString(
		renderToStaticMarkup(
			<OsSettingsFrame pathname={pathname}>
				<p>Page content</p>
			</OsSettingsFrame>,
		),
		"text/html",
	);
}

const nav = (doc: Document) =>
	doc.querySelector('nav[aria-label="Settings sections"]')!;
const current = (doc: Document) =>
	[...nav(doc).querySelectorAll('[aria-current="page"]')].map(
		(link) => link.textContent,
	);

describe("Settings sidebar", () => {
	it("names every menu page exactly as its header trail does", () => {
		const items = settingsGroups({
			isAdmin: true,
			canManageBilling: true,
			canReadBilling: true,
			isDesktop: true,
		}).flatMap((group) => group.items);
		for (const item of items) {
			expect(
				resolveOsShellRouteContext(item.path).crumbs.at(-1)?.label,
				item.path,
			).toBe(item.label);
		}
	});

	it("preserves member reads without exposing admin or billing links", () => {
		const doc = render("/usage");
		expect(doc.querySelector('a[href="/admin"]')).toBeNull();
		expect(doc.querySelector('a[href="/admin/api-keys"]')).toBeNull();
		expect(doc.querySelector('a[href="/admin/billing"]')).toBeNull();
		expect(
			[...nav(doc).querySelectorAll('[data-sidebar="group-label"]')].map(
				(label) => label.textContent,
			),
		).toEqual([
			"Personal",
			"Organization",
			"Connections",
			"Billing",
			"History",
		]);
		expect(nav(doc).textContent).toContain("Usage");
		expect(doc.querySelector('a[href="/audit"]')?.textContent).toBe(
			"Activity log",
		);
		expect(doc.body.textContent).toContain("Page content");
	});
	it("groups every admin destination with an icon", () => {
		state.viewer.role = "owner";
		state.viewer.permissions = ["billing:manage"];
		const doc = render("/admin/connections");
		const groups = [...nav(doc).querySelectorAll('[data-sidebar="group"]')].map(
			(group) => [
				group.querySelector('[data-sidebar="group-label"]')?.textContent,
				[...group.querySelectorAll("a")].map((link) => link.textContent),
			],
		);
		expect(groups).toEqual([
			[
				"Personal",
				["Preferences", "Notifications", "Organizations", "My accounts"],
			],
			[
				"Organization",
				[
					"Organization overview",
					"Routing",
					"Providers",
					"Organization status",
					"Organization profile",
					"Inspect workspaces",
					"Runtime profiles",
					"Policy packs",
					"Website chat",
					"Templates",
				],
			],
			["Connections", ["Connected accounts", "API keys", "Connected agents"]],
			["Billing", ["Usage", "Billing", "Agent payments"]],
			["History", ["Activity log"]],
		]);
		for (const link of nav(doc).querySelectorAll("a"))
			expect(link.querySelector("svg"), link.textContent ?? "").not.toBeNull();
	});
	it("marks only the current page with aria-current and the active state", () => {
		state.viewer.role = "owner";
		const doc = render("/admin/connections");
		expect(current(doc)).toEqual(["Connected accounts"]);
		const active = nav(doc).querySelector('[aria-current="page"]');
		expect(active?.hasAttribute("data-active")).toBe(true);
		expect(active?.hasAttribute("data-settings-active")).toBe(true);
		expect(nav(doc).querySelectorAll("[data-active]")).toHaveLength(1);
	});
	it("marks Billing as the current page without marking Usage", () => {
		state.viewer.role = "owner";
		state.viewer.permissions = ["billing:manage"];
		const doc = render("/admin/billing");
		expect(
			[...doc.querySelectorAll('a[href="/usage"]')].map(
				(link) => link.textContent,
			),
		).toEqual(["Usage"]);
		expect(doc.querySelector('a[href="/admin/billing"]')?.textContent).toBe(
			"Billing",
		);
		expect(current(doc)).toEqual(["Billing"]);
	});
	it("marks linked personal and Mac pages in the shared sidebar", () => {
		const web = render("/account/settings/notifications");
		expect(current(web)).toEqual(["Notifications"]);
		expect(nav(web).textContent).not.toContain("On this Mac");
		expect(current(render("/account/connections"))).toEqual(["My accounts"]);

		vi.stubGlobal("tedixShell", {});
		const desktop = render("/account/settings/coding-tools");
		expect(current(desktop)).toEqual(["Agents"]);
		expect(nav(desktop).textContent).toContain("Account");
		expect(nav(desktop).textContent).toContain("On this Mac");
	});
	it("keeps the Settings sidebar off ordinary pages", () => {
		expect(render("/team").querySelector("nav")).toBeNull();
	});
});
