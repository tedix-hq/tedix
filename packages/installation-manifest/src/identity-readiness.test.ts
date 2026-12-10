import { describe, expect, test } from "bun:test";
import {
	preflightDescopeIdentity,
	renderIdentityReadinessReport,
} from "./identity-readiness";

function fakeDescope(status: number): typeof fetch {
	return (async () =>
		new Response(JSON.stringify({}), {
			status,
			headers: { "content-type": "application/json" },
		})) as typeof fetch;
}

const baseOptions = {
	projectId: "P3example",
	managementKey: "management-secret",
	osUrl: "https://os.example.com/chat",
};

describe("preflightDescopeIdentity", () => {
	test("does not leak the management key in HTTP failure output", async () => {
		const report = await preflightDescopeIdentity({
			...baseOptions,
			fetchImplementation: fakeDescope(403),
		});
		const rendered = renderIdentityReadinessReport(report);

		expect(report.ok).toBe(false);
		expect(rendered).toContain("project export returned HTTP 403");
		expect(rendered).not.toContain("management-secret");
	});
});
