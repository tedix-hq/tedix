import { expect, it } from "vite-plus/test";
import { safeSource } from "@tedix/api-contract/utils/activity-feed";

it("links feed items only to app paths and http(s) sources", () => {
	expect(safeSource("/work/items/11111111-1111-4111-8111-111111111111")).toBe(
		true,
	);
	expect(safeSource("javascript:alert(1)")).toBe(false);
	expect(safeSource("//evil.example")).toBe(false);
});
