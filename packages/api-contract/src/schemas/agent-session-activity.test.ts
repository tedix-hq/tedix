import { describe, expect, it } from "vite-plus/test";
import { ListAgentSessionActivityInputSchema } from "./agent-session-requests";

describe("session activity contract", () => {
	it("does not accept an owner, tenant or arbitrary grant supplied by a tedi", () => {
		const input = { since: "2026-10-01T00:00:00Z" };
		expect(ListAgentSessionActivityInputSchema.safeParse(input).success).toBe(
			true,
		);
		for (const field of ["userId", "organizationId", "delegationId"]) {
			expect(
				ListAgentSessionActivityInputSchema.safeParse({
					...input,
					[field]: "another-owner",
				}).success,
			).toBe(false);
		}
	});
});
