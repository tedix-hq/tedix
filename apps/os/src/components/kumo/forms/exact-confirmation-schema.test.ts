import { describe, expect, it } from "vite-plus/test";
import { exactConfirmationSchema } from "./exact-confirmation-schema";

describe("exactConfirmationSchema", () => {
	it("accepts only the exact visible identifier", () => {
		const schema = exactConfirmationSchema("Tedix", "Organization name");

		expect(schema.parse({ confirmation: "Tedix" })).toEqual({
			confirmation: "Tedix",
		});
		expect(schema.safeParse({ confirmation: "tedix" }).success).toBe(false);
		expect(schema.safeParse({ confirmation: " Tedix " }).success).toBe(false);
	});
});
