import { describe, expect, it } from "vite-plus/test";
import { resolveContractEndpoint } from "./contract-routers";
import { signedInOnlyRole } from "./signed-in-route";

function requiredRole(procedure: string) {
	const route = resolveContractEndpoint(`dispatcherHealth/${procedure}`)?.route;
	if (!route) throw new Error(`Missing dispatcherHealth route: ${procedure}`);
	return signedInOnlyRole(route.tags);
}

describe("signed-in-only route tag", () => {
	it("reserves gateway tests and model discovery for owners", () => {
		expect(requiredRole("testRunnerGateway")).toBe("owner");
		expect(requiredRole("listProviderKeyModels")).toBe("owner");
	});

	it("requires an admin or owner for policy changes and provider management", () => {
		expect(requiredRole("setRunnerPolicy")).toBe("admin_or_owner");
		expect(requiredRole("testProviderKey")).toBe("admin_or_owner");
		expect(requiredRole("restoreRunnerProviders")).toBe("admin_or_owner");
	});

	it("keeps policy reads available without a signed-in role", () => {
		expect(requiredRole("getRunnerPolicy")).toBeUndefined();
	});
});
