import { germanCopy } from "@/shared/os-copy-de";
import { compareReportFigures } from "../lib/report-figures";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import type { Editor } from "./doc-engine";
import { editorChrome } from "./editor-locale";
import {
	mountFigureReview,
	unavailableFigureRange,
} from "./office-figure-review";

type FigureSource = NonNullable<DocumentContent["figureSource"]>;

export function mountDocReportFigures(
	root: HTMLElement,
	bridge: DocClientBridge,
	{
		getEditor,
		source,
		remember,
		canCompare,
	}: {
		getEditor: () => Editor | undefined;
		source: () => FigureSource | undefined;
		remember: (source: FigureSource) => void;
		canCompare: boolean;
	},
) {
	const { show, readRange, isOpen, stop } = mountFigureReview(root, bridge, {
		namespace: "doc.figures",
		source,
		remember,
		instructions: germanCopy(
			"Choose where the sheet lists each label and its number. In the report, use the same label, for example “Total was 250.” Start a separate paragraph with “Historical:” to skip a past figure.",
			"Wähle den Bereich mit Bezeichnungen und Zahlen. Verwende im Bericht dieselbe Bezeichnung, etwa „Summe war 250.“ Beginne für frühere Zahlen einen eigenen Absatz mit „Historisch:“.",
		),
		changedMessage: germanCopy(
			"The report changed. Compare again.",
			"Der Bericht wurde geändert. Gleiche erneut ab.",
		),
		describe: (difference, cell) =>
			germanCopy(
				`Report: ${difference.reportValue} · Sheet ${cell}: ${difference.sheetValue}`,
				`Bericht: ${difference.reportValue} · Tabelle ${cell}: ${difference.sheetValue}`,
			),
		jumpLabel: () => germanCopy("Show in report", "Im Bericht zeigen"),
		scan(rows) {
			const editor = getEditor();
			if (!editor) throw new Error("Document unavailable");
			const doc = editor.state.doc;
			const passages: { text: string; position: number }[] = [];
			doc.descendants((node, position) => {
				if (!node.isTextblock || node.type.spec.code) return;
				passages.push({
					text: node.textBetween(0, node.content.size, "", "\n"),
					position,
				});
				return false;
			});
			const { checked, differences } = compareReportFigures(passages, rows);
			return {
				checked,
				differences,
				current: () => getEditor()?.state.doc === doc,
				jump(difference) {
					const from = difference.position + 1;
					editor
						.chain()
						.setTextSelection({ from, to: from + difference.phrase.length })
						.focus()
						.scrollIntoView()
						.run();
				},
			};
		},
	});
	let request = 0;
	const reminder = document.createElement("dialog");
	reminder.className = "office-figures";
	reminder.setAttribute("aria-labelledby", "doc-recheck-title");
	reminder.innerHTML = editorChrome(
		`<h2 id="doc-recheck-title">Before PDF preview</h2><p></p>
		<form method="dialog"><div class="office-figures-actions"><button value="cancel">Cancel</button>
		<button value="check">Recheck figures</button><button value="preview">Continue to preview</button></div></form>`,
		{
			"Before PDF preview": "Vor der PDF-Vorschau",
			Cancel: "Abbrechen",
			"Recheck figures": "Zahlen erneut abgleichen",
			"Continue to preview": "Weiter zur Vorschau",
		},
	);
	root.append(reminder);
	return {
		show,
		async beforePdf() {
			const saved = source();
			if (!saved) return true;
			if (isOpen() || reminder.open) return false;
			const id = ++request;
			let readable = false;
			if (canCompare) {
				try {
					const { revisionId } = await readRange(saved);
					if (id !== request || !getEditor()) return false;
					if (revisionId === saved.revisionId) return true;
					readable = true;
				} catch {
					// The range could be unavailable or the reader may have lost access.
				}
			}
			if (id !== request || !getEditor()) return false;
			reminder.querySelector("p")!.textContent = readable
				? germanCopy(
						"The sheet changed since the last check. Recheck the figures before exporting?",
						"Die Tabelle wurde seit dem letzten Abgleich geändert. Zahlen vor dem Export erneut abgleichen?",
					)
				: unavailableFigureRange();
			reminder.querySelector<HTMLButtonElement>('[value="check"]')!.hidden =
				!readable;
			reminder.returnValue = "cancel";
			reminder.showModal();
			await new Promise<void>((resolve) =>
				reminder.addEventListener("close", () => resolve(), { once: true }),
			);
			if (id !== request || !getEditor()) return false;
			if (reminder.returnValue === "check") await show(true);
			return reminder.returnValue === "preview";
		},
		stop() {
			++request;
			if (reminder.open) reminder.close();
			reminder.remove();
			stop();
		},
	};
}
