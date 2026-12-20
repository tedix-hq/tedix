import { expect, it, vi } from "vite-plus/test";
import {
	decodeWorkstationInspectionText,
	WorkstationInspectionPanel,
} from "./workstation-inspection-panel";
import {
	decodeWorkstationInventory,
	sameInspectionProvenance,
	statusLabel,
} from "./workstation-inspection-helpers";

vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("@/lib/query-options/work", () => ({}));
vi.mock("@/lib/use-os-preferences", () => ({}));

it("keeps the panel and strict UTF-8 decoder available from the original module", () => {
	expect(WorkstationInspectionPanel).toBeTypeOf("function");
	expect(decodeWorkstationInspectionText("YQBi")).toBe("a\0b");
	expect(decodeWorkstationInspectionText("/w==")).toBeNull();
	expect(decodeWorkstationInspectionText("!")).toBeNull();
});

it("distinguishes an absent inventory from an empty one and formats file status", () => {
	const entry = {
		path: "src/a.ts",
		status: "type_changed",
		rawStatus: "T",
		untracked: false,
	};
	expect(decodeWorkstationInventory({})).toBeNull();
	expect(decodeWorkstationInventory({ files: [] })).toEqual([]);
	expect(decodeWorkstationInventory({ files: [entry] })).toEqual([entry]);
	expect(statusLabel(entry)).toBe("Type Changed");
});

it("rejects file snapshots from a different checkout or before the inventory", () => {
	const inventory = {
		baselineSha: "base",
		currentSha: "head",
		generationId: "generation-2",
		observedAt: "2026-09-23T12:00:00.000Z",
	};
	expect(sameInspectionProvenance(inventory, inventory)).toBe(true);
	for (const change of [
		{ baselineSha: "other-base" },
		{ currentSha: "other-head" },
		{ generationId: "generation-1" },
		{ observedAt: "2026-09-23T11:59:59.999Z" },
	]) {
		expect(
			sameInspectionProvenance(inventory, { ...inventory, ...change }),
		).toBe(false);
	}
});
