import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as captureCheck from "./capture-check";
import { runCaptureCommand } from "./cli-capture-command";
import { parseOptions } from "./options";

beforeEach(() => {
	spyOn(captureCheck, "discoverLocalChats").mockReturnValue([]);
	spyOn(captureCheck, "readPendingEvents").mockReturnValue([]);
});

afterEach(() => mock.restore());

function storedEventPages(cursorIds: Array<string | null>) {
	const timestamp = "2026-01-01T00:00:00.000Z";
	let page = 0;
	return {
		runCode: mock(async () => {
			const id = cursorIds[page++];
			if (id === undefined) throw new Error("Requested an extra page");
			return {
				result: {
					data: [],
					nextCursor:
						id === null ? null : { sourceAt: timestamp, id, snapshotId: 1 },
					coverage: {
						from: timestamp,
						through: timestamp,
						days: [],
						missingDates: [],
					},
				},
			};
		}),
	};
}

test.each([
	["an immediate repeat", ["a", "a"]],
	["a cursor cycle", ["a", "b", "a"]],
] as const)("capture check fails on %s", async (_name, cursorIds) => {
	const client = storedEventPages([...cursorIds]);
	const { options } = parseOptions(["capture", "check"]);

	await expect(runCaptureCommand(client, options, "test")).rejects.toThrow(
		"repeated cursor",
	);
	expect(client.runCode).toHaveBeenCalledTimes(cursorIds.length);
});

test.each([
	{ name: "text", json: false, more: true },
	{ name: "JSON", json: true, more: true },
	{ name: "complete JSON", json: true, more: false },
])(
	"capture check reports the pagination limit in $name output as needed",
	async ({ json, more }) => {
		const stdout = spyOn(console, "log").mockImplementation(() => {});
		const cursorIds = Array.from({ length: 50 }, (_, index) =>
			index === 49 && !more ? null : String(index),
		);
		const client = storedEventPages(cursorIds);
		const { options } = parseOptions([
			"capture",
			"check",
			...(json ? ["--json"] : []),
		]);

		await runCaptureCommand(client, options, "test");

		expect(client.runCode).toHaveBeenCalledTimes(50);
		const output = stdout.mock.calls[0]?.[0] as string;
		const note = json ? JSON.parse(output).note : output;
		if (more) expect(note).toContain("results truncated after 50 pages");
		else expect(note).toBeUndefined();
	},
);
