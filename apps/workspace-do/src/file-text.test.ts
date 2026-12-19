import { describe, expect, test } from "bun:test";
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
		scan: { status: "no_text", text: "" },
		binary: { status: "unsupported", text: "" },
	};
	const outputs: OutputDetail[] = [
		fileOutput("long"),
		fileOutput("scan"),
		{ ...fileOutput("binary"), title: "photo.txt" },
		fileOutput("old"),
		{
			...fileOutput("native"),
			content: { kind: "document", blocks: [] },
		},
	];
	function bindings() {
		const adapters = createInMemoryAdapters();
		// The workspace's own rule: writes by the agent wait for a person.
		const compliance = new SqlComplianceAdapter(
			{ run: () => {}, exec: () => [] } as unknown as WorkspaceStorage,
			{ writesNeedApproval: true },
		);
		const env = buildWorkspaceBindings({
			data: {
				getOutput: async (id: string) =>
					outputs.find((output) => output.id === id) ?? null,
				readFileText: async (file: { resourceId: string }) =>
					texts[file.resourceId] ?? null,
			} as WorkspaceDataPort,
			...adapters,
			compliance,
			actor: { id: "agent", kind: "tedi", organizationId: "o" },
			source: { surface: "workspace_object", traceId: "t" },
		});
		return {
			adapters,
			outputs: env.outputs as {
				readFileText(input: unknown): Promise<Record<string, unknown>>;
				searchFileText(input: unknown): Promise<Record<string, unknown>>;
				revise(input: unknown): Promise<unknown>;
			},
		};
	}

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
		expect(first).toMatchObject({
			readable: true,
			nextStartLine: expect.any(Number),
		});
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
