import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import type { ConsentPermission } from "@/shared/consent-permissions";
import { ConsentPermissionGroups } from "./consent-permission-groups";

describe("ConsentPermissionGroups", () => {
	const permissions: ConsentPermission[] = [
		{
			name: "tedix.read",
			description: "Read your workspace",
			group: "Workspace",
			authority: "Member",
			admin: false,
			required: false,
		},
		{
			name: "tedix.admin",
			description: "Administer your workspace",
			group: "Administration",
			authority: "Admin",
			admin: true,
			required: false,
		},
	];

	it("opens a high-risk group by default and keeps others collapsed", () => {
		const html = renderToStaticMarkup(
			<ConsentPermissionGroups permissions={permissions} />,
		);
		// The admin group is expanded on first paint so elevated authority is
		// never hidden behind a disclosure the operator has to find.
		const container = document.createElement("div");
		container.innerHTML = html;
		const triggers = container.querySelectorAll("button[aria-expanded]");
		expect(triggers[0]?.getAttribute("aria-expanded")).toBe("false");
		expect(triggers[1]?.getAttribute("aria-expanded")).toBe("true");
		expect(html).toContain(">Manage</");
	});

	it("shows selected reads without implying that offered management access is granted", () => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(
			<ConsentPermissionGroups
				permissions={permissions.map((permission) => ({
					...permission,
					group: "Workspace",
				}))}
				selectedScopes={["tedix.read"]}
				onSelectionChange={() => {}}
			/>,
		);
		const summary = container.querySelector("button[aria-expanded]");
		expect(summary?.textContent).toContain("1 selected");
		expect(summary?.textContent).not.toContain("Admin");
		expect(summary?.textContent).not.toContain("Manage");
		const rows = container.querySelectorAll("li");
		expect(rows[0]?.textContent).toContain("Read your workspace");
		expect(rows[1]?.textContent).toContain("Administer your workspace");
		expect(rows[1]?.textContent).toContain("Manage");
		expect(
			rows[0]?.querySelector('[role="checkbox"]')?.getAttribute("aria-checked"),
		).toBe("true");
		expect(
			rows[1]?.querySelector('[role="checkbox"]')?.getAttribute("aria-checked"),
		).toBe("false");
	});
});
