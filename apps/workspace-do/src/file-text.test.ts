import { describe, expect, mock, test } from "bun:test";
import { officeFileText } from "@tedix/api-contract/utils/workspace-file-text";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import type { WorkspaceFileText } from "@tedix/api-contract/utils/workspace-file-text";
import { SqlComplianceAdapter } from "./adapters";
import { buildWorkspaceBindings } from "./bindings";
import type { OutputDetail, WorkspaceDataPort } from "./data-port";
import { fileTextLines, readTextPart, searchTextLines } from "./file-text";
import type { WorkspaceStorage } from "./runtime";
import { renderRun } from "./turn-tool-results";

describe("reading a file's text in parts", () => {
	test("splitting text keeps blank lines but adds none after the final newline", () => {
		expect(fileTextLines("a\n\nb\n")).toEqual(["a", "", "b"]);
		expect(readTextPart(fileTextLines(""), {}, 100)).toMatchObject({
			text: "",
			totalLines: 0,
			nextStartLine: null,
		});
	});

	test("a PDF's matches and parts name the page they are on", () => {
		const pdf = fileTextLines(
			"## Page 1\n\nWelcome\n\n## Page 2\n\nThe deposit\nis €120.",
		);
		expect(searchTextLines(pdf, { query: "deposit" }).matches).toEqual([
			{ line: 7, text: "The deposit", page: 2 },
		]);
		expect(readTextPart(pdf, { startLine: 8 }, 100).page).toBe(2);
		// A heading in another kind of file is not a page to link to.
		const notes = ["# Notes", "## Page 2", "deposit"];
		expect(searchTextLines(notes, { query: "deposit" }).matches).toEqual([
			{ line: 3, text: "deposit" },
		]);
	});

	test("a part stops at the smaller of the size and line count limits", () => {
		const lines = ["ab", "cd", "ef", "gh"];
		expect(readTextPart(lines, { startLine: 2 }, 5)).toEqual({
			text: "cd\nef",
			startLine: 2,
			endLine: 3,
			totalLines: 4,
			nextStartLine: 4,
		});
		expect(readTextPart(lines, { startLine: 2 }, 4)).toMatchObject({
			text: "cd",
			nextStartLine: 3,
		});
		expect(
			readTextPart(lines, { startLine: 3, lineCount: 1 }, 100),
		).toMatchObject({
			text: "ef",
			nextStartLine: 4,
		});
	});

	test("invalid line bounds are rejected", () => {
		const lines = ["a", "b"];
		expect(() => readTextPart(lines, { startLine: 3 }, 100)).toThrow(
			"startLine 3 is past the end of the file, which has 2 lines.",
		);
		expect(() => readTextPart(lines, { startLine: 0 }, 100)).toThrow(
			"startLine must be a whole number from 1",
		);
		expect(() => readTextPart(lines, { lineCount: 1.5 }, 100)).toThrow(
			"lineCount must be a whole number from 1",
		);
	});

	test("a cut line can resume without splitting a character", () => {
		const lines = ["😀".repeat(60), "next"];
		const part = readTextPart(lines, {}, 101);
		expect(part).toMatchObject({
			text: "😀".repeat(50),
			endLine: 1,
			nextStartLine: 2,
			nextStartChar: 101,
			note: expect.stringContaining("startLine 1 and startChar 101"),
		});
		expect(
			readTextPart(
				lines,
				{ startLine: part.endLine, startChar: part.nextStartChar },
				101,
			),
		).toMatchObject({
			text: `${"😀".repeat(10)}\nnext`,
			nextStartLine: null,
		});
	});
});

describe("searching a file's text", () => {
	test("a case-insensitive match remains visible in a bounded excerpt", () => {
		const lines = [
			"Intro",
			`${"a".repeat(500)} Termination Fee ${"b".repeat(500)}`,
		];
		const found = searchTextLines(lines, { query: "termination fee" });
		expect(found.matches).toEqual([
			{ line: 2, text: expect.stringContaining("Termination Fee") },
		]);
		expect(found.matches[0]!.text.length).toBeLessThanOrEqual(242);
	});

	test("a search resumes at the first match beyond its 100-match limit", () => {
		const lines = Array<string>(101).fill("hit");
		const first = searchTextLines(lines, { query: "hit" });
		expect(first.matches).toHaveLength(100);
		expect(first.matches.at(-1)?.line).toBe(100);
		expect(
			searchTextLines(lines, { query: "hit", startLine: first.nextStartLine }),
		).toMatchObject({
			matches: [{ line: 101, text: "hit" }],
			nextStartLine: null,
		});
		expect(() => searchTextLines(["hit"], { query: " " })).toThrow(
			"A search needs text",
		);
	});
});

describe("the agent's file reads", () => {
	const fileOutput = (id: string): OutputDetail => ({
		id,
		title: `${id}.pdf`,
		kind: "document",
		status: "active",
		revision: 1,
		revisionId: `rev-${id}`,
		updatedAt: "",
		content: {
			kind: "document",
			blocks: [],
			file: {
				workspaceId: "10000000-0000-4000-8000-000000000001",
				resourceId: id,
			},
		},
	});
	// Quotes and newlines make the rendered result larger than the raw text.
	const long = Array.from({ length: 3_800 }, (_, index) => `"q" ${index + 1}`);
	long.push("renewal date: 14 March 2031");
	const texts: Record<string, WorkspaceFileText> = {
		long: { status: "text", text: long.join("\n") },
		budget: { status: "text", text: "Budget approved." },
		schedule: { status: "text", text: "Kickoff is Thursday." },
		staffing: { status: "text", text: "Two people are available." },
		scan: { status: "no_text", text: "" },
		binary: { status: "unsupported", text: "" },
	};
	const workspaceId = "10000000-0000-4000-8000-000000000001";
	const contract = "10000000-0000-4000-8000-000000000002";
	const prices = "10000000-0000-4000-8000-000000000003";
	const notes = "10000000-0000-4000-8000-000000000004";
	const conversationId = "10000000-0000-4000-8000-000000000005";
	texts[contract] = {
		status: "text",
		format: "pdf",
		text: "## Page 1\n\nDeposit: €120\n\n## Page 2\n\n(This page has no readable text.)",
	};
	texts[prices] = {
		status: "text",
		format: "csv",
		text: officeFileText({
			kind: "sheet",
			format: "csv",
			sheets: [
				{
					name: "Sheet1",
					rows: [
						["Item", "Deposit"],
						["Rental | weekend", 150],
					],
					formulas: [],
				},
			],
			truncated: false,
		}),
	};
	texts[notes] = {
		status: "text",
		format: "text",
		text: "Meeting notes\nCheck the deposit before signing.",
	};
	const outputs: OutputDetail[] = [
		fileOutput("long"),
		fileOutput("budget"),
		fileOutput("schedule"),
		fileOutput("staffing"),
		fileOutput("scan"),
		{ ...fileOutput("binary"), title: "photo.txt" },
		fileOutput("old"),
		{ ...fileOutput(contract), revision: 2 },
		fileOutput(prices),
		{
			...fileOutput("native"),
			content: { kind: "document", blocks: [] },
		},
	];
	function bindings(kind = "tedi") {
		const adapters = createInMemoryAdapters();
		const readFileText = mock(
			async (file: { resourceId: string }) => texts[file.resourceId] ?? null,
		);
		// The workspace's own rule: writes by the agent wait for a person.
		const compliance = new SqlComplianceAdapter(
			{ run: () => {}, exec: () => [] } as unknown as WorkspaceStorage,
			{ writesNeedApproval: true },
		);
		const env = buildWorkspaceBindings({
			data: {
				getOutput: async (id: string) =>
					outputs.find((output) => output.id === id) ?? null,
				readFileText,
			} as WorkspaceDataPort,
			...adapters,
			compliance,
			actor: { id: "agent", kind, organizationId: "o" },
			chatFile: async (id) =>
				id === notes
					? {
							workspaceId,
							resourceId: notes,
							filename: "Notes.txt",
							chat: { conversationId, seq: 4 },
						}
					: null,
			source: { surface: "workspace_object", traceId: "t" },
		});
		return {
			adapters,
			readFileText,
			documents: env.documents as {
				read(input: { outputId: string }): Promise<unknown>;
			},
			outputs: env.outputs as {
				get(outputId: string): Promise<unknown>;
				readFileText(input: unknown): Promise<Record<string, unknown>>;
				readFileSource(input: unknown): Promise<Record<string, unknown>>;
				searchFileText(input: unknown): Promise<Record<string, unknown>>;
				revise(input: unknown): Promise<unknown>;
			},
		};
	}

	test("one batch of opens returns the full text of three small uploads", async () => {
		const { documents, outputs: files, readFileText } = bindings();
		const opened = await Promise.all([
			files.get("budget"),
			documents.read({ outputId: "schedule" }),
			files.get("staffing"),
		]);
		expect(opened).toMatchObject(
			["budget", "schedule", "staffing"].map((id) => ({
				id,
				fileText: {
					readable: true,
					text: texts[id]!.text,
					nextStartLine: null,
				},
			})),
		);
		expect(
			readFileText.mock.calls.map(([file]) => file.resourceId).sort(),
		).toEqual(["budget", "schedule", "staffing"]);
		const rendered = renderRun({ ok: true, result: opened, logs: [] });
		expect(rendered).not.toContain("[truncated");
		for (const id of ["budget", "schedule", "staffing"])
			expect(rendered).toContain(texts[id]!.text);
	});

	test("file reads and searches run without write approval; read parts fit the tool result", async () => {
		const { outputs: files, adapters } = bindings();
		await expect(
			files.revise({
				outputId: "native",
				expectedRevision: 1,
				content: { kind: "document", blocks: [] },
			}),
		).rejects.toThrow("Approval required");

		const first = await files.readFileText({ outputId: "long" });
		expect(first.readable).toBe(true);
		expect(first.nextStartLine).toBeTypeOf("number");
		const last = await files.readFileText({
			outputId: "long",
			startLine: first.nextStartLine,
		});
		expect(last.nextStartLine).toBeNull();
		expect(`${first.text}\n${last.text}`).toBe(long.join("\n"));
		for (const part of [first, last])
			expect(renderRun({ ok: true, result: part, logs: [] })).not.toContain(
				"[truncated",
			);

		expect(
			await files.searchFileText({ outputId: "long", query: "renewal" }),
		).toMatchObject({
			readable: true,
			matches: [{ line: 3_801, text: "renewal date: 14 March 2031" }],
		});
		const records = await adapters.accountability.list();
		expect(
			records.filter(
				(record) =>
					record.decision.riskTier === "read" && record.outcome === "applied",
			),
		).toHaveLength(3);
	});

	test("unreadable files report why their text is unavailable", async () => {
		const { outputs: files } = bindings();
		expect(await files.readFileText({ outputId: "scan" })).toMatchObject({
			readable: false,
			reason: expect.stringContaining("This PDF has no readable text"),
		});
		expect(await files.readFileText({ outputId: "binary" })).toMatchObject({
			readable: false,
			title: "photo.txt",
			reason: expect.stringContaining("This file has no text to read here"),
		});
		expect(
			await files.searchFileText({ outputId: "old", query: "x" }),
		).toMatchObject({
			readable: false,
			reason: expect.stringContaining("upload the file again"),
		});
	});

	test.each(["agent", "tedi"])(
		"%s can cite conflicting uploaded sources and chat lines",
		async (kind) => {
			const { outputs: files } = bindings(kind);
			const pdf = {
				outputId: contract,
				revision: 2,
				locator: { kind: "pdf", page: 1 },
			};
			const workbook = {
				outputId: prices,
				revision: 1,
				locator: { kind: "workbook", sheet: "Sheet1", range: "B2" },
			};
			const upload = {
				outputId: notes,
				revision: 1,
				chatOnly: true,
				locator: { kind: "text", firstLine: 2, lastLine: 2 },
			};
			for (const [input, path, phrase] of [
				[pdf, `/outputs/${contract}`, "Deposit: €120"],
				[workbook, `/outputs/${prices}`, "| 2 | 150 |"],
				[
					upload,
					`/workspace/${workspaceId}`,
					"Check the deposit before signing.",
				],
			] as const) {
				const result = await files.readFileSource(input);
				expect(result).toMatchObject({
					readable: true,
					text: expect.stringContaining(phrase),
				});
				const link = new URL(String(result.href), "https://sample.invalid");
				expect(link.pathname).toBe(path);
				expect(link.searchParams.get("sourceVersion")).toBe(
					String(input.revision),
				);
				expect(JSON.parse(link.searchParams.get("sourceLocation")!)).toEqual(
					input.locator,
				);
				if (input === upload)
					expect(link.searchParams.get("chatFile")).toBe(`${notes}:4`);
			}
			await expect(
				files.readFileSource({ ...pdf, revision: 1 }),
			).rejects.toThrow("file version changed");
			for (const locator of [
				{ kind: "pdf", page: 2 },
				{ kind: "pdf", page: 99 },
			]) {
				const result = await files.readFileSource({ ...pdf, locator });
				expect(result).toMatchObject({ readable: false });
				expect(result).not.toHaveProperty("href");
			}
			await expect(
				files.readFileSource({ ...upload, chatOnly: false }),
			).rejects.toThrow("unavailable");
			expect(
				await files.readFileSource({
					...workbook,
					locator: { ...workbook.locator, range: "C2" },
				}),
			).not.toHaveProperty("href");
		},
	);

	test("a native document and an unknown output are not uploaded files", async () => {
		const { outputs: files } = bindings();
		await expect(files.readFileText({ outputId: "native" })).rejects.toThrow(
			"This is not an uploaded file",
		);
		await expect(files.readFileText({ outputId: "missing" })).rejects.toThrow(
			"File not found or unavailable",
		);
	});
});
