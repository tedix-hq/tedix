import { validateCodeChangeSchema } from "@/collab/ot/code-change-validation";
import { MAX_MESSAGE_BYTES } from "@/collab/protocol";
import { canonicalJsonText } from "@/lib/diff/canonical-json";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { describe, expect, it } from "vite-plus/test";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { projectWorkbook } from "@tedix/api-contract/utils/workbook-literals";
import {
	blocksFromRichText,
	richTextFromBlocks,
} from "@tedix/api-contract/utils/os-document";

describe("output authoring models", () => {
	it("round-trips the block projection through Tiptap JSON", () => {
		const blocks = [
			{ type: "heading" as const, level: 2, text: "Plan" },
			{ type: "list" as const, ordered: false, items: ["One", "Two"] },
		];
		expect(blocksFromRichText(richTextFromBlocks(blocks))).toEqual(blocks);
	});

	it("keeps image media in rich text while producing a valid bounded semantic projection", () => {
		const src = "data:image/png;base64," + "A".repeat(256 * 1024 - 30);
		const richText = {
			type: "doc" as const,
			content: [
				{
					type: "image",
					attrs: { src, alt: "Bank receipt", width: 800, height: 400 },
				},
			],
		};
		const blocks = blocksFromRichText(richText);
		const content = { kind: "document", richText, blocks };
		expect(blocks).toEqual([
			{ type: "paragraph", text: "[Image: Bank receipt]" },
		]);
		expect(OsOutputContentSchema.safeParse(content).success).toBe(true);
		expect(content.richText.content[0]?.attrs.src).toBe(src);
		const text = canonicalJsonText(content);
		expect(() =>
			validateCodeChangeSchema([["content.json", { set: text }]]),
		).not.toThrow();
		expect(
			new TextEncoder().encode(
				JSON.stringify({ change: [["content.json", { set: text }]] }),
			).length,
		).toBeLessThan(MAX_MESSAGE_BYTES);
	});

	it("creates a workbook from the sheet projection while preserving it", () => {
		const projection = {
			kind: "sheet" as const,
			columns: ["A", "B"],
			rows: [[1, "two"]],
		};
		const workbook = workbookFromProjection(projection);
		expect(projectWorkbook(workbook)).toMatchObject(projection);
		expect(
			OsOutputContentSchema.safeParse(projectWorkbook(workbook)).success,
		).toBe(true);
	});
});
