import { expect, spyOn, test } from "bun:test";
import { parseOptions } from "./options";
import { runRulesCommand, type RulesCommandContext } from "./rules";
import * as native from "./work-native";

test("rules list accepts only nonnegative decimal integer offsets", async () => {
	const call = spyOn(native, "callConfiguredNativeTool").mockResolvedValue({
		rules: [],
		nextOffset: null,
	});
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	const run = (offset: string) => {
		const { options } = parseOptions(["rules", "list", "--offset", offset]);
		return runRulesCommand({
			client: {} as RulesCommandContext["client"],
			workspace: "test",
			json: true,
			positionals: options.positionals ?? [],
			offset: options.offset,
		});
	};

	try {
		for (const offset of ["0x10", "", " ", "1e2"]) {
			expect(await run(offset)).toBe(2);
			expect(stderr).toHaveBeenLastCalledWith(
				"--offset must be a whole number, 0 or more",
			);
			stderr.mockClear();
		}
		expect(call).not.toHaveBeenCalled();

		expect(await run("0")).toBe(0);
		expect(call).toHaveBeenLastCalledWith(
			expect.anything(),
			"memory.list_rules",
			{
				offset: 0,
			},
		);
		expect(await run("25")).toBe(0);
		expect(call).toHaveBeenLastCalledWith(
			expect.anything(),
			"memory.list_rules",
			{
				offset: 25,
			},
		);
	} finally {
		call.mockRestore();
		stderr.mockRestore();
		stdout.mockRestore();
	}
});
