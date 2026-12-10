import { describe, expect, test } from "bun:test";
import { parseBrowserWorkspaceSelection } from "./browser-workspace-selection";

describe("browser workspace selection", () => {
	test("accepts only the expected callback state and a valid slug", () => {
		expect(
			parseBrowserWorkspaceSelection(
				"/workspace?state=one-time&organization=acme&tenant=org_acme",
				"one-time",
			),
		).toEqual({
			organization: "acme",
			tenant: "org_acme",
			organizations: [{ organization: "acme", tenant: "org_acme" }],
		});
		expect(
			parseBrowserWorkspaceSelection(
				"/workspace?state=wrong&organization=acme&tenant=org_acme",
				"one-time",
			),
		).toBeNull();
		expect(
			parseBrowserWorkspaceSelection(
				"/workspace?state=one-time&organization=https://evil.example&tenant=org_acme",
				"one-time",
			),
		).toBeNull();
		expect(
			parseBrowserWorkspaceSelection(
				"/workspace?state=one-time&organization=acme&tenant=https://evil.example",
				"one-time",
			),
		).toBeNull();
		const selected = parseBrowserWorkspaceSelection(
			"/workspace?state=one-time&organization=acme&tenant=org_acme&selected_org=acme&selected_tenant=org_acme&selected_org=other&selected_tenant=org_other&scope=mcp%3Aapps.read&scope=connections.read&scope=connections.execute",
			"one-time",
		);
		expect(selected?.organizations).toEqual([
			{ organization: "acme", tenant: "org_acme" },
			{ organization: "other", tenant: "org_other" },
		]);
		expect(selected?.scopes).toEqual([
			"mcp:apps.read",
			"connections.read",
			"connections.execute",
		]);
		expect(
			parseBrowserWorkspaceSelection(
				"/workspace?state=one-time&organization=acme&tenant=org_acme&selected_org=other&selected_tenant=org_other",
				"one-time",
			),
		).toBeNull();
	});
});
