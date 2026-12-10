import { describe, expect, it } from "vite-plus/test";
import { isReservedAppSlug } from "./app";

describe("isReservedAppSlug", () => {
	it("flags the platform-routing slugs (case-insensitive)", () => {
		for (const s of ["home", "kernel", "tedix-unified", "HOME", "Kernel"]) {
			expect(isReservedAppSlug(s)).toBe(true);
		}
	});
});
