import { expect, it } from "vite-plus/test";
import { type BillingSubjectRow, byCapUse, capUse } from "./billing-table";

const row = (
	name: string,
	usedCredits: number,
	monthlyCapCredits: number | null,
	topUpCredits = 0,
): BillingSubjectRow => ({
	id: name,
	name,
	usedCredits,
	monthlyCapCredits,
	topUpCredits,
});

it("puts whoever stops first at the top, counting top-ups and a cap of zero", () => {
	const rows = [
		row("uncapped heavy", 9_000, null),
		row("topped up", 100, 100, 100),
		row("near", 85, 100),
		row("blocked by zero", 0, 0),
		row("unused", 0, 100),
	].sort(byCapUse);
	expect(rows.map((entry) => [entry.name, capUse(entry)?.state])).toEqual([
		["blocked by zero", "reached"],
		["near", "near"],
		["topped up", "ok"],
		["unused", "ok"],
		["uncapped heavy", undefined],
	]);
});
