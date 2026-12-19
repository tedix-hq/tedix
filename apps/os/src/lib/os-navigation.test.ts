import { expect, it } from "vite-plus/test";
import { resolveOsTenant } from "@/shared/os-tenant";
import { matchOsPage, osPageParents, osPagePath } from "./os-navigation";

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

it("uses the named settings section in navigation", () => {
	expect(matchOsPage("/account/settings/notifications")?.page.label).toBe(
		"Notifications",
	);
});
