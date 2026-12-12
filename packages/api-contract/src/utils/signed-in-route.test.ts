import { describe, expect, it } from "vite-plus/test";
import { resolveContractEndpoint } from "./contract-routers";
import { signedInOnlyRole } from "./signed-in-route";

describe("signed-in-only route tag", () => {
	it.each([
		"dispatcherHealth/testRunnerGateway",
		"dispatcherHealth/listProviderKeyModels",
	])("%s needs a signed-in owner", (endpoint) => {
		expect(
			signedInOnlyRole(resolveContractEndpoint(endpoint)?.route?.tags),
		).toBe("owner");
	});

	it.each([
		"dispatcherHealth/setRunnerPolicy",
		"dispatcherHealth/testProviderKey",
		"dispatcherHealth/restoreRunnerProviders",
	])("%s needs a signed-in admin or owner", (endpoint) => {
		expect(
			signedInOnlyRole(resolveContractEndpoint(endpoint)?.route?.tags),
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
