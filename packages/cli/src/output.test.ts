import { expect, test } from "bun:test";
import { parseOptions } from "./options";
import { parseOutputShow } from "./output-show";
import { listWorkspaceOutputs, parseOutputListRequest } from "./output";

test("output list keeps the login profile and queries the OS library for the requested workspace and kind", async () => {
	const workspaceId = "11111111-1111-4111-8111-111111111111";
	const { options } = parseOptions([
		"--workspace",
		"connect",
		"output",
		"list",
		"--workspace",
		workspaceId,
		"--kind=sheet",
		"--json",
	]);
	expect(options.workspace).toBe("connect");
	const request = parseOutputListRequest(options);
	const output = {
		id: "22222222-2222-4222-8222-222222222222",
		title: "Quarterly report",
		kind: "sheet",
		updatedAt: "2026-12-11T12:00:00Z",
	};
	const client = {
		runCode: async (source: string) => {
			const args = source.match(/os\.list_os_output_library\((.*)\)/);
			expect(JSON.parse(args![1]!)).toMatchObject({
				workspaceId,
				kind: "sheet",
				_fields: expect.arrayContaining(["items.currentRevision.revision"]),
			});
			return {
				items: [{ output, currentRevision: { revision: 3 } }],
				truncated: true,
			};
		},
	};
	expect(JSON.parse(await listWorkspaceOutputs(client, request))).toEqual({
		outputs: [{ ...output, revision: 3 }],
		truncated: true,
	});

	const table = await listWorkspaceOutputs(client, {
		...request,
		json: false,
	});
	const [, row, footer] = table.split("\n");
	const [listedId, ...details] = row!.split(/\s{2,}/);
	expect(details).toEqual([output.title, output.kind, "3", output.updatedAt]);
	const show = parseOptions(["output", "show", listedId!]);
	expect(parseOutputShow(show.options).outputId).toBe(output.id);
	expect(footer).toMatch(/first|truncated|more/i);
});

test("output list rejects a malformed library row", async () => {
	const item = { output: null, currentRevision: { revision: 3 } };
	const client = {
		runCode: async () => ({ items: [item], truncated: false }),
	};
	await expect(
		listWorkspaceOutputs(client, {
			workspaceId: "11111111-1111-4111-8111-111111111111",
			json: false,
		}),
	).rejects.toThrow(/workspace library/i);
});
