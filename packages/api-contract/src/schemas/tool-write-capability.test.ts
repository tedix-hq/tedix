import { expect, it } from "vite-plus/test";
import { resolveToolAnnotations } from "./tools";

it("bounded operational metadata cannot clear an explicit destructive hint", () => {
	expect(
		resolveToolAnnotations({
			annotations: { destructiveHint: true },
			meta: {
				"com.tedix/policy": {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
		})?.destructiveHint,
	).toBe(true);
});
