import type {
	OsRichTextDocument,
	OsRichTextNode,
} from "@tedix/api-contract/schemas/os-output-document";
import { richTextToMarkdown } from "../lib/rich-text-markdown";
import type { DocClientBridge } from "./doc-client-types";
import type { Editor } from "./doc-engine";

export function createDocExport(context: {
	bridge: DocClientBridge;
	slot: string;
	editor: Editor | undefined;
	loaded:
		| { output: { title: string }; revision: { revision: number } }
		| undefined;
	available: boolean;
	destroyed: boolean;
	dirty: boolean;
	visitor: boolean;
	save: (asked?: boolean) => Promise<void>;
	say: (text: string, error?: boolean) => void;
	reason: (error: unknown, fallback: string) => string;
}) {
	const { bridge, slot, visitor, save, say, reason } = context;
	async function exportAs(
		format: string,
		name: string,
		revisionHeader = false,
	) {
		if (!context.loaded || !context.available) return;
		try {
			await save(false);
			if (context.destroyed) return;
			if (format === "md") {
				const richText = context.editor!.getJSON() as OsRichTextDocument;
				// Fetch each stored picture once, even if it appears more than once.
				const stored = new Map<string, string>();
				const collect = (nodes: OsRichTextNode[] = []) => {
					for (const node of nodes) {
						const src = node.type === "image" && node.attrs?.src;
						if (typeof src === "string" && src.startsWith("tedix-asset:"))
							stored.set(src, "");
						collect(node.content);
					}
				};
				collect(richText.content);
				await Promise.all(
					[...stored.keys()].map((url) =>
						bridge
							.call<{ dataUrl: string }>("outputs.image", { slot, url })
							.then(
								(image) => stored.set(url, image.dataUrl),
								() => undefined,
							),
					),
				);
				let unembeddedPictures = 0;
				const text = richTextToMarkdown(richText, (source) => {
					const dataUrl = stored.get(source);
					if (dataUrl) return dataUrl;
					if (stored.has(source)) unembeddedPictures++;
					return source;
				});
				await bridge.call("app.download", {
					filename:
						(context.loaded.output.title || "Document").replace(
							/[\\/:*?"<>|]/g,
							"_",
						) + ".md",
					mimeType: "text/markdown",
					text,
				});
				const pictureNotice =
					unembeddedPictures === 1
						? " 1 picture couldn't be embedded; its original link was kept."
						: unembeddedPictures > 1
							? ` ${unembeddedPictures} pictures couldn't be embedded; their original links were kept.`
							: "";
				say(
					`Exported as ${name}.${pictureNotice} Colours, sizes and alignment are not part of Markdown.`,
				);
				return;
			}
			await bridge.call("app.exportOutput", {
				slot,
				format,
				...(revisionHeader ? { revisionHeader: true } : {}),
				expectedRevision: context.loaded.revision.revision,
			});
			say(
				`Exported as ${name}.${context.dirty ? " Your newest changes are not in it yet." : ""}`,
			);
		} catch (error) {
			say(reason(error, "Export failed"), true);
		}
	}
	const exports = (
		[
			["md", "Markdown"],
			["docx", "Word"],
			["pdf", "PDF"],
			["pdf", "PDF with title and revision", true],
			["html", "HTML"],
			["png", "PNG"],
		] as const
	).filter(([format]) => !visitor || format === "md");
	return { exportAs, exports };
}
