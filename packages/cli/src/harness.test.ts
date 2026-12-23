import { expect, it, mock, spyOn } from "bun:test";
import { runHarnessCommand } from "./harness";
import { parseOptions } from "./options";

const createdAt = "2026-01-02T03:04:05.000Z";
const version = { id: "hv_1", createdAt };

it.each([
	{ name: "text", json: false, version },
	{ name: "JSON", json: true, version },
	{ name: "JSON when no version is active", json: true, version: null },
])("shows the active harness in $name", async (example) => {
	const runCode = mock(async (_source: string) => ({
		result: { version: example.version },
	}));
	const stdout = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(
			await runHarnessCommand({
				client: { runCode },
				json: example.json,
				positionals: ["active", "example-tedi"],
			}),
		).toBe(0);
		expect(runCode).toHaveBeenCalledTimes(1);
		expect(runCode.mock.calls[0]?.[0]).toContain(
			"example_tedi.get_active_harness_version(",
		);
		const output = stdout.mock.calls.flat().join("\n");
		if (example.json) {
			expect(JSON.parse(output)).toEqual(
				example.version ? { id: "hv_1", promotedAt: createdAt } : null,
			);
		} else {
			expect(output.trimStart()).not.toStartWith("{");
			expect(output).toContain(version.id);
			expect(output).toContain(createdAt);
		}
	} finally {
		stdout.mockRestore();
	}
});

it.each([
	{ name: "an extra positional", args: ["hv_2"] },
	{ name: "--limit", args: ["--limit", "5"] },
])(
	"rejects $name on harness compare without calling the gateway",
	async (example) => {
		const { options } = parseOptions([
			"-w",
			"connect",
			"harness",
			"compare",
			"example-tedi",
			"hv_1",
			...example.args,
		]);
		const runCode = mock(async (_source: string) => ({ result: null }));
		const stderr = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(
				await runHarnessCommand({
					client: { runCode },
					json: options.json,
					positionals: options.positionals ?? [],
					limit: options.limit,
					base: options.harnessBase,
				}),
			).toBe(1);
			expect(stderr).toHaveBeenCalled();
			expect(runCode).not.toHaveBeenCalled();
		} finally {
			stderr.mockRestore();
		}
	},
);
