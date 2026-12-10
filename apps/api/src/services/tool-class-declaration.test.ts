import { describe, expect, it } from "vite-plus/test";
import { resolveToolClassForSave } from "./tool-class-declaration";

const tier = {
	"com.tedix/policy": {
		riskTier: "bounded_write",
		blastRadius: "single_resource",
	},
};
const save = (
	overrides: Partial<Parameters<typeof resolveToolClassForSave>[0]>,
) =>
	resolveToolClassForSave({
		toolId: "tidy_notes",
		writeCapability: "write",
		meta: null,
		classStated: true,
		tierStated: false,
		...overrides,
	});

describe("tool class on save", () => {
	it("refuses a write without an explicit risk tier", () => {
		const result = save({});
		expect(result.ok ? "" : result.reason).toContain("has no risk tier");
	});

	it("refuses a destructive tool stated as a bounded write", () => {
		const result = save({
			writeCapability: "destructive",
			meta: tier,
			tierStated: true,
		});
		expect(result.ok ? "" : result.reason).toContain("declared destructive");
	});
});
