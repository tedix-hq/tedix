import { describe, expect, it } from "vite-plus/test";
import { resolveContractEndpoint } from "./contract-routers";
import { signedInOnlyRole } from "./signed-in-route";

describe("signed-in-only route tag", () => {
	it.each([
		"dispatcherHealth/setRunnerPolicy",
		"dispatcherHealth/testRunnerGateway",
		"dispatcherHealth/testProviderKey",
		"dispatcherHealth/listProviderKeyModels",
	])("%s needs a signed-in owner", (endpoint) => {
		expect(
			signedInOnlyRole(resolveContractEndpoint(endpoint)?.route?.tags),
		).toBe("owner");
	});

	it("requires an admin or owner to restore providers", () => {
		expect(
			signedInOnlyRole(
				resolveContractEndpoint("dispatcherHealth/restoreRunnerProviders")
					?.route?.tags,
			),
		).toBe("admin_or_owner");
	});

	it("leaves a read route ordinary", () => {
		expect(
			signedInOnlyRole(
				resolveContractEndpoint("dispatcherHealth/getRunnerPolicy")?.route
					?.tags,
			),
		).toBeUndefined();
	});
});
