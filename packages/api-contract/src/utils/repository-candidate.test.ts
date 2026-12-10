import { describe, expect, it } from "vite-plus/test";
import { InitializeRepositoryCandidateInputSchema } from "../schemas/repository-candidate";

describe("bounded repository candidate protocol", () => {
	it("refuses traversal, duplicate and excessive selections before repository access", () => {
		const input = {
			id: "11111111-1111-4111-8111-111111111111",
			attemptId: "22222222-2222-4222-8222-222222222222",
			expectedBaseRevision: "a".repeat(40),
		};
		for (const paths of [
			["../secret"],
			["/absolute"],
			["a", "a"],
			[Array.from({ length: 33 }, () => "a").join("/")],
			Array.from({ length: 9 }, (_, i) => `${i}.txt`),
		])
			expect(
				InitializeRepositoryCandidateInputSchema.safeParse({ ...input, paths })
					.success,
			).toBe(false);
	});
});
