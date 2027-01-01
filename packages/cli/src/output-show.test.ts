import { expect, test } from "bun:test";
import { parseOptions } from "./options";
import { parseOutputShow, showOutput } from "./output-show";

const outputId = "11111111-1111-4111-8111-111111111111";
const compactRevision = {
	id: "22222222-2222-4222-8222-222222222222",
	outputId,
	revision: 1,
	note: null,
	producedBy: null,
	createdAt: "2026-12-11T00:00:00Z",
};
const fullRevision = {
	...compactRevision,
	organizationId: "test-org",
	accessEnvelope: null,
	createdByKind: "user",
	createdById: "test-user",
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
				...compactRevision,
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
						],
					},
				},
			},
		};
	}, args);
	expect(text).toBe("# Current text\n");
});

test("--sheet rejects a document Output", async () => {
	const read = async () => ({
		currentRevision: {
			...compactRevision,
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
		/--sheet/,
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
					...fullRevision,
					content: {
						kind: "sheet",
						rows: [],
						columns: [],
						workbook: {
							activeSheetId: "second",
							sheets: [
								firstTab,
								{ ...firstTab, id: "second", name: "Second", rows: [] },
							],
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
	expect(notices.join("\n")).toMatch(/1 of 2.*First/);
	const json = await showOutput(
		read,
		showArgs("--format", "json", "--revision", "1"),
	);
	expect(JSON.parse(json).content.workbook.sheets).toMatchObject([
		{ id: "first" },
		{ id: "second" },
	]);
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
			...compactRevision,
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
	const notices: string[] = [];
	expect(
		await showOutput(read, showArgs("--sheet", "2"), (message) =>
			notices.push(message),
		),
	).toBe("Label\r\nsecond\r\n");
	expect(notices).toEqual([]);
	await expect(showOutput(read, showArgs("--sheet", "3"))).rejects.toThrow(
		"No sheet",
	);
	expect(() => showArgs("--format", "json", "--sheet", "2")).toThrow();
});

test("prints a presentation as JSON with only the revision metadata returned", async () => {
	const content = {
		kind: "presentation",
		slides: [],
		deck: { width: 1200, height: 675, activeSlideId: "one", slides: [] },
	};
	for (const revision of [compactRevision, fullRevision]) {
		const currentRevision = { ...revision, content };
		const json = await showOutput(
			async () => ({ currentRevision }),
			showArgs(),
		);
		expect(JSON.parse(json)).toEqual(currentRevision);
	}
});
