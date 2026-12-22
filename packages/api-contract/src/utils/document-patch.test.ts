import { describe, expect, it } from "vite-plus/test";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { blocksFromRichText, richTextFromBlocks } from "./os-document";
import { applyDocumentBlockPatch } from "./document-patch";

const paragraph = (text: string): OsRichTextNode => ({
	type: "paragraph",
	content: [{ type: "text", text }],
});
function document(
	nodes: OsRichTextNode[],
): Extract<OsOutputContent, { kind: "document" }> {
	const richText = { type: "doc" as const, content: nodes };
	return { kind: "document", richText, blocks: blocksFromRichText(richText) };
}

describe("document block patches over rich text", () => {
	it("retains untouched tables, images, unprojected artwork and attached-file references", () => {
		const table = richTextFromBlocks([
			{
				type: "table",
				headers: ["Name"],
				rows: [["Value"]],
				widths: [240],
				align: ["right"],
			},
		]).content[0]!;
		table.attrs = { borderColor: "#abcdef" };
		const image: OsRichTextNode = {
			type: "image",
			attrs: {
				src: "data:image/png;base64,AA==",
				alt: "Artwork",
				width: 320,
				height: 200,
			},
		};
		const artwork: OsRichTextNode = {
			type: "drawing",
			attrs: { elements: [{ x: 1, y: 2 }] },
		};
		const literal = {
			...paragraph("# Keep this literal heading"),
			attrs: { textAlign: "center" },
		};
		const content = document([
			artwork,
			paragraph("Edit"),
			table,
			image,
			literal,
		]);
		content.file = {
			workspaceId: "11111111-1111-4111-8111-111111111111",
			resourceId: "22222222-2222-4222-8222-222222222222",
		};
		const untouchedBlocks = content.blocks.slice(1);
		const patched = applyDocumentBlockPatch(content, [
			{ op: "replace", index: 0, block: { type: "paragraph", text: "Edited" } },
		]);
		expect(patched.richText?.content).toEqual([
			artwork,
			paragraph("Edited"),
			table,
			image,
			literal,
		]);
		expect(patched.file).toEqual(content.file);
		expect(patched.blocks).toEqual([
			{ type: "paragraph", text: "Edited" },
			...untouchedBlocks,
		]);
	});
});
