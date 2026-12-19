import { describe, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";

const getOrganizationBySlug = vi.fn();
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationBySlug: (...args: unknown[]) => getOrganizationBySlug(...args),
}));
vi.mock("@tedix/db/queries/tools/discovery", () => ({
	listToolInvocationLabelsForOrganization: vi.fn(async () => []),
}));

const { handleWidgetBranding } = await import("./widget-branding");

const database = {} as DbClient;

describe("handleWidgetBranding", () => {
	it("returns only the published branding allowlist", async () => {
		getOrganizationBySlug.mockResolvedValue({
			metadata: {
				tediWidget: {
					version: 1,
					title: "Karbot",
					analyticsEnabled: true,
					webMcpProfile: { routes: [{ id: "orders", tools: ["acme.orders"] }] },
					audience: { mode: "selected", userIds: ["6190"] },
				},
			},
		});
		const body = (await (
			await handleWidgetBranding("acme", database)
		).json()) as { branding: Record<string, unknown> };

		expect(body.branding.title).toBe("Karbot");
		expect(body.branding.webMcpProfile).toBeUndefined();
		expect(body.branding.audience).toBeUndefined();
		expect(body.branding.analyticsEnabled).toBeUndefined();
	});

	it("answers an unknown or malformed tenant without disclosing either, and never queries for a malformed slug", async () => {
		getOrganizationBySlug.mockReset().mockResolvedValue(undefined);
		for (const tenant of ["does-not-exist", "../admin", "", "A".repeat(80)]) {
			const response = await handleWidgetBranding(tenant, database);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(
				expect.objectContaining({ branding: {} }),
			);
		}
		expect(getOrganizationBySlug).toHaveBeenCalledTimes(1);
	});
});
