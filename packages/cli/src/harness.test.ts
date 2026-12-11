import { expect, it, mock, spyOn } from "bun:test";
import { runHarnessCommand } from "./harness";
import { parseOptions } from "./options";

const createdAt = "2026-01-02T03:04:05.000Z";
const version = { id: "hv_1", createdAt };

it.each([
	{
		name: "text",
		flags: [],
		version,
		output: `Active version: hv_1\nPromoted at: ${createdAt}`,
	},
	{
		name: "JSON",
		flags: ["--json"],
		version,
		output: JSON.stringify({ id: "hv_1", promotedAt: createdAt }, null, 2),
	},
	{
		name: "text when no version is active",
		flags: [],
		version: null,
		output: "No active harness version.",
	},
	{
		name: "JSON when no version is active",
		flags: ["--json"],
		version: null,
		output: "null",
	},
])("shows the active harness in $name", async (example) => {
	const { command, options } = parseOptions([
		"-w",
		"connect",
		"harness",
		"active",
		"example-tedi",
		...example.flags,
	]);
	const runCode = mock(async (_source: string) => ({
		result: { version: example.version },
	}));
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(command).toBe("harness");
		expect(
			await runHarnessCommand({
				client: { runCode },
				json: options.json,
				positionals: options.positionals ?? [],
			}),
		).toBe(0);
		expect(runCode.mock.calls).toEqual([
			["async () => await example_tedi.get_active_harness_version({})"],
		]);
		expect(stdout.mock.calls).toEqual([[example.output]]);
	} finally {
		stdout.mockRestore();
	}
});
