import { describe, expect, mock, test } from "bun:test";
import { listAvailableWorkspaces } from "./account";

describe("listAvailableWorkspaces", () => {
	test("reads the list with one program and no tool discovery", async () => {
		const runCode = mock(async (_source: string) => ({
			result: [{ organizationId: "org-1", organizationSlug: "acme" }],
		}));
		expect(await listAvailableWorkspaces({ client: { runCode } })).toEqual([
			{
				org: "org-1",
				slug: "acme",
				name: "acme",
				gatewayUrl: null,
				descopeTenantId: null,
			},
		]);
		// `discover.*` makes Connect load every selected organization's tools.
		expect(runCode).toHaveBeenCalledTimes(1);
		expect(runCode.mock.calls[0]?.[0]).not.toContain("discover.");
	});

	test("reports a refused or missing organization list instead of an empty one", async () => {
		const list = (runCode: () => Promise<unknown>) =>
			listAvailableWorkspaces({ client: { runCode } });
		await expect(
			list(async () => ({
				result: { ok: false, error: "Sign-in required", status: 401 },
			})),
		).rejects.toThrow("Sign-in required");
		await expect(
			list(async () => {
				throw new Error("tedix is not defined");
			}),
		).rejects.toThrow("does not expose an authorized organization list");
	});
});
