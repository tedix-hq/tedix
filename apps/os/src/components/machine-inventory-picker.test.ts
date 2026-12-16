import { describe, expect, it } from "vite-plus/test";
import { machineInventoryChoices } from "@/components/machine-inventory-picker";

const item = (principalId: string, principalName: string, n: number) =>
	({
		principalId,
		principalName,
		sessionId: `sess-secret-${n}`,
		clientRecordId: `client-secret-${n}`,
		mcpServerId: "srv",
	}) as never;

describe("machineInventoryChoices", () => {
	it("hides ids from labels and keeps repeated principals distinct", () => {
		const choices = machineInventoryChoices([
			item("p1", "Aaron's MacBook", 1),
			item("p1", "Aaron's MacBook", 2),
			item("p2", "Build box", 3),
		]);
		const labels = choices.map((c) => c.label);
		expect(labels).toEqual([
			"Aaron's MacBook #1",
			"Aaron's MacBook #2",
			"Build box",
		]);
		for (const c of choices) expect(c.label).not.toMatch(/secret/);
		expect(new Set(choices.map((c) => c.value)).size).toBe(3);
		expect(choices[0]?.value).toContain("sess-secret-1");
	});
});
