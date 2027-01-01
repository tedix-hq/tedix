import { describe, expect, it, vi } from "vite-plus/test";
import { publishMain } from "./publisher";

describe("publisher write access", () => {
	it("is given for no other repository and no deletion", async () => {
		const fetchImpl = vi.fn();
		const input = {
			organizationId: "o",
			tediId: "t",
			workItemId: "w",
			attemptId: "a",
			installationId: 1,
			repositoryId: 2,
			repository: "tedix-hq/tedix",
			expected: "a".repeat(40),
			next: "b".repeat(40),
			pack: "",
		};
		for (const change of [
			{ repository: "tedix-hq/other" },
			{ next: "0".repeat(40) },
		])
			expect(
				await publishMain(
					{ GITHUB_APP_ENABLED: "true" },
					{ ...input, ...change },
					fetchImpl,
				),
			).toBe("refused");
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});
