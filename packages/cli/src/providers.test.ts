import { expect, test } from "bun:test";
import { providersTable } from "./providers";

test("providers list prints a header with a Name column, and a sentence when empty", () => {
	expect(providersTable([])).toBe("No providers are set up.");
	const [header, row] = providersTable([
		{
			id: "codex",
			name: "Codex",
			kind: "subscription",
			enabled: true,
			status: "working",
			spendUsd: 1.5,
		},
	]).split("\n");
	expect(header?.split(/\s{2,}/)).toEqual([
		"ID",
		"Name",
		"Kind",
		"On",
		"Status",
		"Spend",
	]);
	expect(row?.split(/\s{2,}/)).toEqual([
		"codex",
		"Codex",
		"subscription",
		"on",
		"working",
		"$1.50",
	]);
});
