import { describe, expect, test } from "bun:test";
import { developerInstallationManifest } from "./developer-example";
import { certifyInstallationManifest } from "./schema";

function example(): Record<string, any> {
	return structuredClone(developerInstallationManifest);
}

describe("installation manifest", () => {
	test("rejects secret values, secret-like bootstrap values, and provider mappings", () => {
		const secretValue = example();
		secretValue.secretRequirements[0].value = "not-allowed";
		const bootstrapSecret = example();
		bootstrapSecret.bootstrap.inputs[0].name = "API_TOKEN";
		const providerMapping = example();
		providerMapping.bootstrap.inputs[0].value = [
			"pass:",
			"//Example/Token",
		].join("");
		const workerVar = example();
		workerVar.workers[0].vars.API_TOKEN = "not-allowed";

		expect(certifyInstallationManifest(secretValue).success).toBe(false);
		expect(certifyInstallationManifest(bootstrapSecret).issues).toContainEqual(
			expect.objectContaining({ code: "bootstrap.secret-like-input" }),
		);
		expect(certifyInstallationManifest(providerMapping).issues).toContainEqual(
			expect.objectContaining({ code: "secret.pass-reference" }),
		);
		expect(certifyInstallationManifest(workerVar).issues).toContainEqual(
			expect.objectContaining({ code: "worker.secret-like-var" }),
		);
	});
});
