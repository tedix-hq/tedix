import { describe, expect, it } from "vite-plus/test";
import { workspaceTemplateReturnHref } from "./os-layout-routing";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const exploreFromWorkspace = {
	pathname: "/blueprints",
	search: { view: "explore" },
	state: { __TSR_index: 1, templateReturnWorkspaceId: workspaceId },
};

describe("workspace template return", () => {
	it("returns from Explore to the originating workspace's Files", () => {
		expect(workspaceTemplateReturnHref(exploreFromWorkspace)).toBe(
			`/workspace/${workspaceId}?pane=files`,
		);
	});

	it("leaves normal Settings and direct template links to the usual back action", () => {
		expect(
			workspaceTemplateReturnHref({
				...exploreFromWorkspace,
				pathname: "/account/settings",
			}),
		).toBeUndefined();
		expect(
			workspaceTemplateReturnHref({
				...exploreFromWorkspace,
				search: { install: "template" },
				state: { __TSR_index: 1 },
			}),
		).toBeUndefined();
		expect(
			workspaceTemplateReturnHref({
				...exploreFromWorkspace,
				search: { view: "explore", templateReturnWorkspaceId: workspaceId },
				state: { __TSR_index: 1 },
			}),
		).toBeUndefined();
	});

	it("rejects a return value that is not a workspace ID", () => {
		expect(
			workspaceTemplateReturnHref({
				...exploreFromWorkspace,
				state: { __TSR_index: 1, templateReturnWorkspaceId: "//example.com" },
			}),
		).toBeUndefined();
	});
});
