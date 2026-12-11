import { expect, test } from "bun:test";
import { parseOptions } from "./options";
import { listWorkspaceOutputs, parseOutputListRequest } from "./output";

test("output list keeps the login profile and queries the OS library for the requested workspace and kind", async () => {
	const workspaceId = "11111111-1111-4111-8111-111111111111";
	const { command, options } = parseOptions([
		"--workspace",
		"connect",
		"output",
		"list",
		"--workspace",
		workspaceId,
		"--kind=sheet",
		"--json",
	]);
	expect(command).toBe("output");
	expect(options.workspace).toBe("connect");
	const output = {
		id: "22222222-2222-4222-8222-222222222222",
		title: "Quarterly report",
		kind: "sheet",
		updatedAt: "2026-12-11T12:00:00Z",
	};
	const client = {
		runCode: async (source: string) => {
			expect(source).toStartWith(
				"async () => await os.list_os_output_library(",
			);
			expect(source).toContain(`"workspaceId":"${workspaceId}","kind":"sheet"`);
			expect(source).toContain('"items.currentRevision.revision"');
			return {
				items: [{ output, currentRevision: { revision: 3 } }],
				truncated: true,
			};
		},
	};
	expect(
		JSON.parse(
			await listWorkspaceOutputs(client, parseOutputListRequest(options)),
		),
	).toEqual({ outputs: [{ ...output, revision: 3 }], truncated: true });
});
