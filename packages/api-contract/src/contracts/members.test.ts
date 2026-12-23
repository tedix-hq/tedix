import { describe, expect, it } from "vite-plus/test";
import { membersContract } from "./members";

describe("listMembers pagination input", () => {
	const schema = membersContract.listMembers["~orpc"].inputSchemas[0]!;
	const organizationId = "00000000-0000-4000-8000-000000000001";

	it("accepts integer query-string limit and offset", () => {
		const page = schema.parse({ organizationId, limit: "10", offset: "0" });
		expect(page).toMatchObject({ limit: 10, offset: 0 });
	});

	it("rejects fractional limit and offset", () => {
		expect(schema.safeParse({ organizationId, limit: "1.5" }).success).toBe(
			false,
		);
		expect(schema.safeParse({ organizationId, offset: "0.5" }).success).toBe(
			false,
		);
	});
});
