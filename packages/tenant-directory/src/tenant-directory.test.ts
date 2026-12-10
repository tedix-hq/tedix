import { expect, test } from "vite-plus/test";
import { resolveSurfaceTenant } from "./index";

test("resolves only a provisionable label under the platform domain to a tenant", () => {
	const options = {
		platformDomain: "tedix.dev",
		expectedSurface: "mcp",
	} as const;
	expect(resolveSurfaceTenant("acme.mcp.tedix.dev", options)).toMatchObject({
		surface: "mcp",
		kind: "tenant",
		slug: "acme",
	});
	for (const host of ["bad-.mcp.tedix.dev", "acme.mcp.tedix.dev.evil.example"])
		expect(resolveSurfaceTenant(host, options).kind).not.toBe("tenant");
});
