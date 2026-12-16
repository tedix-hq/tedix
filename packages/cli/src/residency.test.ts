import { expect, spyOn, test } from "bun:test";
import { gatewayExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { runResidencyCommand } from "./residency";

test("residency providers omits unexpected fields from the catalog", async () => {
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	const provider = {
		memberKey: "example",
		revision: 1,
		execution: gatewayExecutionIdentity({
			ref: "gateway/example/model",
			baseUrl: "https://models.example.com",
			model: "example-model",
		}),
		modalities: ["text"],
		jurisdiction: "global",
		credentialRef: "example",
		evidenceRef: "example",
		expiresAt: "2027-01-01T00:00:00Z",
		enabled: true,
	};
	try {
		const exitCode = await runResidencyCommand({
			client: {
				runCode: async () => [{ ...provider, displayName: "Example" }],
			},
			json: true,
			positionals: ["providers"],
		});
		expect(exitCode).toBe(0);
		expect(stdout.mock.calls).toEqual([[JSON.stringify([provider], null, 2)]]);
	} finally {
		stdout.mockRestore();
	}
});

test("residency show gives update guidance when an expected field is missing", async () => {
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	try {
		const exitCode = await runResidencyCommand({
			client: {
				runCode: async () => ({
					mode: "eu",
					version: 1,
					updatedAt: null,
					updatedBy: null,
				}),
			},
			json: false,
			positionals: ["show"],
		});
		expect(exitCode).toBe(1);
		expect(stderr.mock.calls).toEqual([
			[
				"The residency show response is not what this CLI expects: revision is missing. The server may be newer than this CLI; run `tedix update` and retry.",
			],
		]);
	} finally {
		stderr.mockRestore();
	}
});
