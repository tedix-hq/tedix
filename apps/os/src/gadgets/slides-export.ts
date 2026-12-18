import type { SlidesClientBridge } from "./slides-context";

export const EXPORTS = [
	["pptx", "PowerPoint"],
	["pdf", "PDF"],
	["html", "HTML"],
	["outline", "Outline"],
] as const;

export type SlidesExportFormat = (typeof EXPORTS)[number][0];

export async function exportSlides(
	bridge: SlidesClientBridge,
	slot: string,
	format: SlidesExportFormat,
	expectedRevision: number,
) {
	if (format === "outline") {
		const result = await bridge.call<{
			title: string;
			mimeType: string;
			text: string;
		}>("app.call", { method: "exportOutline", args: [{}] });
		await bridge.call("app.download", {
			filename: `${result.title.replace(/[\\/:*?"<>|]/g, "_")}.md`,
			mimeType: result.mimeType,
			text: result.text,
		});
	} else {
		await bridge.call("app.exportOutput", { slot, format, expectedRevision });
	}
}
