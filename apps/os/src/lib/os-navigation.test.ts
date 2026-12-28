import { expect, it } from "vite-plus/test";
import { resolveOsTenant } from "@/shared/os-tenant";
import { matchOsPage, osPageParents, osPagePath } from "./os-navigation";
import { SIDEBAR_PAGES } from "./sidebar-pages";

it("binds only exact managed tenant hosts and rejects unrelated or malformed ones", () => {
	expect(resolveOsTenant("acme.os.tedix.dev")).toEqual({
		kind: "tenant",
		slug: "acme",
	});
	expect(resolveOsTenant("app.tedix.dev")).toEqual({ kind: "invalid" });
	expect(resolveOsTenant("-bad.os.tedix.dev")).toEqual({ kind: "invalid" });
	expect(resolveOsTenant("nested.tenant.os.tedix.tech")).toEqual({
		kind: "invalid",
	});
	expect(resolveOsTenant("os.attacker.tech")).toEqual({ kind: "invalid" });
});

it("matches the new-tedi route before a tedi ID", () => {
	expect(matchOsPage("/team/new/")).toMatchObject({
		page: { id: "team-new" },
		params: {},
	});
});

it("builds parent links for a parameterized route from the matched URL", () => {
	const match = matchOsPage("/apps/example-app/settings");
	expect(match?.page.id).toBe("app-settings");
	const { page, params } = match!;
	expect(
		osPageParents(page).map((parent) => osPagePath(parent, params)),
	).toEqual(["/apps", "/apps/example-app", "/apps/example-app/settings"]);
});

it.each(SIDEBAR_PAGES.usage.sections)(
	"keeps Usage › %s in Settings",
	(section) => {
		const page = matchOsPage(`/usage/${section}`)?.page;
		expect(page?.settings).toBe(true);
		expect(osPageParents(page!).at(-2)?.path).toBe("/usage");
	},
);

it("uses the named settings section in navigation", () => {
	expect(matchOsPage("/account/settings/notifications")?.page.label).toBe(
		"Notifications",
	);
});
