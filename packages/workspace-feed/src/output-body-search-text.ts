import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";

function documentText(node: OsRichTextNode): string {
	if (node.type === "hardBreak") return " ";
	if (node.text !== undefined) return node.text;
	const children = node.content ?? [];
	const inline = children.every(
		(child) => child.type === "text" || child.type === "hardBreak",
	);
	return children.map(documentText).join(inline ? "" : " ");
}

/**
 * One line per top-level Doc block or slide, including empty lines so that
 * the index is also the position in that saved revision. Keep media payloads,
 * formatting and other non-visible metadata out of full-body search.
 */
export function outputBodySearchText(value: unknown): string | undefined {
	if (
		!value ||
		typeof value !== "object" ||
		!("kind" in value) ||
		(value.kind !== "document" && value.kind !== "presentation")
	)
		return undefined;
	const { success, data } = OsOutputContentSchema.safeParse(value);
	if (!success) return undefined;
	const lines =
		data.kind === "document" && !data.file
			? data.richText.content.map(documentText)
			: data.kind === "presentation"
				? data.deck.slides.map((slide) =>
						// A slide's name is often its title: list the same words once.
						[
							...new Set(
								[
									slide.name,
									...slide.elements.flatMap(({ text, props }) => [
										text,
										props?.eyebrow,
										props?.title,
										props?.body,
										props?.label,
									]),
								].map((part) => part?.trim()),
							),
						].join(" "),
					)
				: undefined;
	return lines
		?.map((text) => text.replace(/[\s\u0000]+/g, " ").trim())
		.join("\n");
}

/** Legacy plain text and wrapped uploads have no revision-bound block position. */
export function storedOutputBodySearchText(content: string): string {
	let value: unknown;
	try {
		value = JSON.parse(content);
	} catch {
		return "";
	}
	return outputBodySearchText(value) ?? "";
}
