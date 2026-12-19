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

test("--sheet rejects a document Output", async () => {
	const read = async () => ({
		currentRevision: {
			...revision,
			content: {
				kind: "document",
				blocks: [],
				richText: {
					type: "doc",
					content: [
						{ type: "paragraph", content: [{ type: "text", text: "Hello" }] },
					],
				},
			},
		},
	});
	await expect(showOutput(read, showArgs("--sheet", "1"))).rejects.toThrow(
		"--sheet applies only to sheet Outputs",
	);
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
	const notices: string[] = [];
	expect(
		await showOutput(read, showArgs("--revision", "1"), (m) => notices.push(m)),
	).toBe('Label\r\n"A, B"\r\n\'=2+2\r\n');
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain("Showing sheet 1 of 2 (First)");
	notices.length = 0;
	const secondTab = await showOutput(
		read,
		showArgs("--revision", "1", "--sheet", "2"),
		(m) => notices.push(m),
	);
	expect(secondTab).toBe('Label\r\n"A, B"\r\n\'=2+2\r\n');
	expect(notices).toEqual([]);
	const json = await showOutput(
		read,
		showArgs("--format", "json", "--revision", "1"),
	);
	expect(JSON.parse(json).content.workbook.sheets).toHaveLength(2);
});

test("--sheet picks a tab by name or position and rejects unknown tabs", async () => {
	const tab = (id: string, name: string, value: string) => ({
		id,
		name,
		columns: [{ id: "a", label: "Label" }],
		rows: [[{ value }]],
	});
	const read = async () => ({
		currentRevision: {
			...revision,
			content: {
				kind: "sheet",
				rows: [],
				columns: [],
				workbook: {
					activeSheetId: "one",
					sheets: [tab("one", "Q1", "first"), tab("two", "Q2", "second")],
				},
			},
		},
	});
	expect(await showOutput(read, showArgs("--sheet", "Q2"))).toBe(
		"Label\r\nsecond\r\n",
	);
	expect(await showOutput(read, showArgs("--sheet", "1"))).toBe(
		"Label\r\nfirst\r\n",
	);
	await expect(showOutput(read, showArgs("--sheet", "3"))).rejects.toThrow(
		"No sheet",
	);
	expect(() => showArgs("--format", "json", "--sheet", "2")).toThrow(
		"--sheet cannot be used",
	);
});
