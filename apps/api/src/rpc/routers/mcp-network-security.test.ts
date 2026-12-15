import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getAppsByOrganization: vi.fn(),
	listSetupToolsForOrganization: vi.fn(),
	getToolsByAppId: vi.fn(),
}));

vi.mock("@tedix/db/queries/apps", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getAppsByOrganization: mocks.getAppsByOrganization };
});

vi.mock("@tedix/db/queries/tools", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		listSetupToolsForOrganization: mocks.listSetupToolsForOrganization,
		getToolsByAppId: mocks.getToolsByAppId,
	};
});

import { listApprovedDestinations } from "./mcp-network-security";

const context = { db: {} } as unknown as BaseContext;

describe("listApprovedDestinations", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getAppsByOrganization.mockResolvedValue([
			{
				id: "app-zeta",
				slug: "zeta",
				customMcpDomain: null,
				metadata: {},
			},
			{
				id: "app-alpha",
				slug: "alpha",
				customMcpDomain: "alpha.example.com",
				metadata: {
					mcpConfig: { upstreamMcpUrl: "https://upstream.alpha.example/mcp" },
				},
			},
		]);
		mocks.listSetupToolsForOrganization.mockResolvedValue([
			{
				id: "tool-1",
				appId: "app-zeta",
				toolId: "zeta.one",
				config: { endpoint: "https://zeta-origin.example/mcp" },
			},
			{
				id: "tool-2",
				appId: "app-alpha",
				toolId: "alpha.one",
				config: { mcpServerUrl: "https://alpha-tools.example/mcp" },
			},
			{
				id: "tool-3",
				appId: "app-alpha",
				toolId: "alpha.two",
				config: {
					baseUrl: "https://alpha-base.example/api",
					endpoint: "no-scheme-endpoint",
				},
			},
		]);
	});

	it("reads all organization tools in one query and sorts destinations by app slug", async () => {
		const destinations = await listApprovedDestinations(context, "org-1");

		expect(mocks.listSetupToolsForOrganization).toHaveBeenCalledTimes(1);
		expect(mocks.listSetupToolsForOrganization).toHaveBeenCalledWith(
			context.db,
			"org-1",
		);
		expect(mocks.getToolsByAppId).not.toHaveBeenCalled();
		expect(destinations).toEqual([
			{ appSlug: "alpha", url: "https://alpha.mcp.tedix.dev/mcp" },
			{ appSlug: "alpha", url: "https://alpha.example.com/" },
			{ appSlug: "alpha", url: "https://upstream.alpha.example/mcp" },
			{ appSlug: "alpha", url: "https://alpha-tools.example/mcp" },
			{ appSlug: "alpha", url: "https://alpha-base.example/api" },
			{ appSlug: "zeta", url: "https://zeta.mcp.tedix.dev/mcp" },
			{ appSlug: "zeta", url: "https://zeta-origin.example/mcp" },
		]);
	});
});
