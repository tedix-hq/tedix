import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMemoryImport } from "./learn-memory";

test("the feedback preview includes a note with CRLF front matter", async () => {
	const dir = mkdtempSync(join(tmpdir(), "memory-crlf-fixture-"));
	try {
		const file = join(dir, "feedback.md");
		writeFileSync(
			file,
			"---\r\ntype: feedback\r\ndescription: Status guidance\r\n---\r\nKeep status updates concise.\r\n",
		);
		let output = "";
		await runMemoryImport(["--directory", dir, "--type", "feedback"], {
			write: (line) => {
				output = line;
			},
		});
		expect(JSON.parse(output)).toEqual({
			preview: true,
			count: 1,
			files: [file],
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an import keeps note details local and reports the recorded rule when the next extraction fails", async () => {
	const dir = mkdtempSync(join(tmpdir(), "memory-partial-fixture-"));
	try {
		const recordedFile = join(dir, "01-recorded.md");
		const failingFile = join(dir, "02-failing.md");
		writeFileSync(
			recordedFile,
			"---\ndescription: Status guidance\ntype: feedback\n---\nShow concise status.\nPRIVATE_NOTE_DETAIL",
		);
		writeFileSync(
			failingFile,
			"---\ndescription: Review guidance\ntype: feedback\n---\nReview the result.",
		);
		const receipt = {
			lessons: [
				{ id: "lesson-1", text: "Show concise status.", status: "pending" },
			],
		};
		const uploads: string[] = [];
		const output: string[] = [];

		await expect(
			runMemoryImport(["--directory", dir, "--apply", "--json"], {
				defaultTarget: {
					workspace: "fixture",
					organization: "org_fixture",
					org: "org_fixture",
					mcpUrl: "https://fixture.invalid/mcp",
				},
				runModel: async (prompt) =>
					prompt.includes("Show concise status.")
						? '{"text":"Show concise status.","quote":"Show concise status."}'
						: "I could not extract a rule.",
				read: async (_args, _ms, input) => {
					uploads.push(input!);
					return receipt;
				},
				write: (line) => output.push(line),
			}),
		).rejects.toThrow(failingFile);

		expect(uploads).toHaveLength(1);
		expect(uploads[0]).toContain(recordedFile);
		expect(uploads[0]).toContain("Show concise status.");
		expect(uploads[0]).not.toContain("PRIVATE_NOTE_DETAIL");
		expect(output.map((line) => JSON.parse(line))).toEqual([
			{ preview: false, count: 1, files: [recordedFile], results: [receipt] },
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
