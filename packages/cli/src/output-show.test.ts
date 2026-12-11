import { expect, test } from "bun:test";
import { parseOptions } from "./options";
import { parseOutputShow, showOutput } from "./output-show";

const outputId = "11111111-1111-4111-8111-111111111111";
const revision = {
	id: "22222222-2222-4222-8222-222222222222",
	organizationId: "test-org",
	outputId,
	revision: 1,
	note: null,
	producedBy: null,
	accessEnvelope: null,
	createdByKind: "user",
	createdById: "test-user",
	createdAt: "2026-12-11T00:00:00Z",
};

function showArgs(...args: string[]) {
	const { options } = parseOptions([
		"-w",
		"connect",
		"output",
		"show",
		outputId,
		...args,
	]);
	return parseOutputShow(options);
}

test("prints the current document's rich text as Markdown", async () => {
	const args = showArgs("--format=md");
	const text = await showOutput(async (callable, input) => {
		expect(callable).toBe("os.get_os_output");
		expect(input).toEqual({ outputId });
		return {
			currentRevision: {
				...revision,
				revision: 2,
				content: {
					kind: "document",
					blocks: [],
					richText: {
						type: "doc",
						content: [
							{
								type: "heading",
								attrs: { level: 1 },
								content: [{ type: "text", text: "Current text" }],
							},
							{
								type: "paragraph",
								content: [
									{
										type: "text",
										text: "Important",
										marks: [{ type: "bold" }],
									},
								],
							},
						],
					},
				},
			},
		};
	}, args);
	expect(text).toBe("# Current text\n\n**Important**\n");
});

test("prints an exact earlier sheet revision and preserves all tabs in JSON", async () => {
	const firstTab = {
		id: "first",
		name: "First",
		columns: [{ id: "a", label: "Label" }],
		rows: [[{ value: "A, B" }], [{ value: "=2+2" }]],
	};
	const read = async (callable: string, input: Record<string, unknown>) => {
		expect(callable).toBe("os.get_os_output_history");
		expect(input).toEqual({ outputId, revision: 1 });
		return {
			revisions: [
				{
					...revision,
					content: {
						kind: "sheet",
						rows: [],
						columns: [],
						workbook: {
							activeSheetId: "second",
							sheets: [firstTab, { ...firstTab, id: "second", name: "Second" }],
						},
					},
				},
			],
		};
	};
	expect(await showOutput(read, showArgs("--revision", "1"))).toBe(
		'Label\r\n"A, B"\r\n\'=2+2\r\n',
	);
	const json = await showOutput(
		read,
		showArgs("--format", "json", "--revision", "1"),
	);
	expect(JSON.parse(json).content.workbook.sheets).toHaveLength(2);
});
