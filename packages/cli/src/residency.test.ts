import { expect, spyOn, test } from "bun:test";
import { rootHelp } from "./command-registry";
import { parseOptions } from "./options";
import { runResidencyCommand } from "./residency";

test("residency show prints the gateway policy as text and JSON", async () => {
	expect(rootHelp()).toContain("tedix residency <show|providers>");
	const policy = { mode: "eu", revision: 1, updatedAt: null, updatedBy: null };
	const client = {
		runCode: async (source: string) => {
			expect(source).toBe(
				"async () => await organizations.get_data_residency({})",
			);
			return { executionId: "fixture", result: JSON.stringify(policy) };
		},
	};
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		for (const flags of [[], ["--json"]]) {
			const { options } = parseOptions(["residency", "show", ...flags]);
			expect(
				await runResidencyCommand({
					client,
					json: options.json,
					positionals: options.positionals ?? [],
				}),
			).toBe(0);
		}
		expect(log.mock.calls[0]).toEqual(["Model data residency: EU only"]);
		expect(JSON.parse(String(log.mock.calls[1]?.[0]))).toEqual(policy);
	} finally {
		log.mockRestore();
	}
});
