import { OS_SLIDE_TABLE_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import {
	parseWorkbookRange,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { germanCopy } from "@/shared/os-copy-de";
import { compareReportFigures } from "../lib/report-figures";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import type { Editor } from "./doc-engine";
import { editorChrome } from "./editor-locale";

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
	const dialog = document.createElement("dialog");
	dialog.className = "doc-figures";
	dialog.setAttribute("aria-labelledby", "doc-figures-title");
	dialog.innerHTML = editorChrome(
		`<h2 id="doc-figures-title">Check figures against a sheet</h2>
		<p>Choose where the sheet lists each label and its number. In the report, use the same label, for example “Total was 250.” Start a separate paragraph with “Historical:” to skip a past figure.</p>
		<form>
			<label>Sheet file <select name="file"></select></label>
			<label>Sheet tab <select name="tab"></select></label>
			<label>Label and number range <input name="range" placeholder="A1:B10" maxlength="32" required></label>
			<small>Use two columns: label on the left, plain number on the right. Up to 20 rows.</small>
			<div class="doc-figures-actions">
				<button type="button" name="close">Close</button>
				<button type="submit">Compare figures</button>
			</div>
		</form>
		<p role="status"></p><ul></ul>`,
		{
			"Check figures against a sheet": "Zahlen mit einer Tabelle abgleichen",
			"Choose where the sheet lists each label and its number. In the report, use the same label, for example “Total was 250.” Start a separate paragraph with “Historical:” to skip a past figure.":
				"Wähle den Bereich mit Bezeichnungen und Zahlen. Verwende im Bericht dieselbe Bezeichnung, etwa „Summe war 250.“ Beginne für frühere Zahlen einen eigenen Absatz mit „Historisch:“.",
			"Sheet file": "Tabellendatei",
			"Sheet tab": "Tabellenblatt",
			"Label and number range": "Bereich mit Bezeichnungen und Zahlen",
			"Use two columns: label on the left, plain number on the right. Up to 20 rows.":
				"Nutze bis zu 20 Zeilen: links die Bezeichnung, rechts die Zahl (Dezimalpunkt).",
			Close: "Schließen",
			"Compare figures": "Zahlen abgleichen",
		},
	);
	root.append(dialog);
	const form = dialog.querySelector("form")!;
	const file = form.querySelector<HTMLSelectElement>("[name=file]")!;
	const tab = form.querySelector<HTMLSelectElement>("[name=tab]")!;
	const rangeInput = form.querySelector<HTMLInputElement>("[name=range]")!;
	const compare = form.querySelector<HTMLButtonElement>("[type=submit]")!;
	const status = dialog.querySelector<HTMLElement>("[role=status]")!;
	const results = dialog.querySelector("ul")!;
	const filePrompt = germanCopy("Choose a sheet file", "Tabellendatei wählen");
	const tabPrompt = germanCopy("Choose a tab", "Tabellenblatt wählen");
	const unavailable = germanCopy(
		"You can’t access the saved sheet range. No sheet values are shown.",
		"Kein Zugriff auf den gespeicherten Tabellenbereich. Es werden keine Tabellenwerte angezeigt.",
	);
	const readRange = ({
		outputId,
		sheetId,
		range,
	}: Omit<FigureSource, "revisionId">) =>
		bridge.call<{ rows: string[][]; revisionId: string }>("doc.figures.check", {
			kind: "table",
			outputId,
			sheetId,
			range,
		});
	let request = 0;
	const active = (id: number) => dialog.open && id === request;
	const clear = (message = "") => {
		results.replaceChildren();
		status.textContent = message;
	};
	dialog.onclose = () => {
		if (!dialog.open) clear();
	};
	const updateInputs = (busy = false) => {
		file.disabled = busy || file.options.length < 2;
		tab.disabled = busy || tab.options.length < 2;
		rangeInput.disabled = busy;
		compare.disabled = busy || !file.value || !tab.value;
	};
	form.querySelector<HTMLButtonElement>("[name=close]")!.onclick = () =>
		dialog.close();
	async function loadTabs(savedTab?: string) {
		const id = ++request;
		tab.replaceChildren(new Option(tabPrompt, ""));
		clear();
		updateInputs();
		if (!file.value) return;
		clear(germanCopy("Loading tabs…", "Tabellenblätter werden geladen…"));
		try {
			const tabs = await bridge.call<{ id: string; name: string }[]>(
				"doc.figures.tabs",
				file.value,
			);
			if (!active(id)) return;
			tab.append(...tabs.map(({ id, name }) => new Option(name, id)));
			if (savedTab) tab.value = savedTab;
			else if (tabs.length === 1) tab.selectedIndex = 1;
			clear(savedTab && !tab.value ? unavailable : "");
		} catch {
			if (!active(id)) return;
			clear(unavailable);
		}
		updateInputs();
		return !!tab.value;
	}
	file.onchange = () => void loadTabs();
	tab.onchange = () => {
		clear();
		updateInputs();
	};
	rangeInput.oninput = () => clear();
	form.onsubmit = async (event) => {
		event.preventDefault();
		if (compare.disabled) return;
		const range = parseWorkbookRange(rangeInput.value);
		if (
			!range ||
			range.columnEnd - range.columnStart !== 1 ||
			range.rowEnd - range.rowStart >= OS_SLIDE_TABLE_MAX_ROWS
		) {
			clear(
				germanCopy(
					"Enter a two-column range of up to 20 rows, such as A1:B10.",
					"Gib einen zweispaltigen Bereich mit bis zu 20 Zeilen ein, etwa A1:B10.",
				),
			);
			rangeInput.focus();
			return;
		}
		const id = ++request;
		clear(germanCopy("Checking figures…", "Zahlen werden abgeglichen…"));
		updateInputs(true);
		try {
			const selection = {
				outputId: file.value,
				sheetId: tab.value,
				range: workbookRangeText(range),
			};
			const { rows, revisionId } = await readRange(selection);
			if (!active(id)) return;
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
			remember({ ...selection, revisionId });
			clear(
				checked
					? germanCopy(
							`Checked: ${checked}. Differences to review: ${differences.length}.`,
							`Geprüft: ${checked}. Abweichungen: ${differences.length}.`,
						)
					: germanCopy(
							"No comparable figures found. Check the labels, numbers, and range.",
							"Keine vergleichbaren Zahlen gefunden. Prüfe Bezeichnungen, Zahlen und Bereich.",
						),
			);
			for (const difference of differences) {
				const item = document.createElement("li");
				const text = document.createElement("strong");
				text.textContent = difference.phrase;
				const cell = workbookRangeText({
					rowStart: range.rowStart + difference.row,
					rowEnd: range.rowStart + difference.row,
					columnStart: range.columnEnd,
					columnEnd: range.columnEnd,
				});
				const values = document.createElement("span");
				values.textContent = germanCopy(
					`Report: ${difference.reportValue} · Sheet ${cell}: ${difference.sheetValue}`,
					`Bericht: ${difference.reportValue} · Tabelle ${cell}: ${difference.sheetValue}`,
				);
				const jump = document.createElement("button");
				jump.type = "button";
				jump.textContent = germanCopy("Show in report", "Im Bericht zeigen");
				jump.onclick = () => {
					if (getEditor()?.state.doc !== doc) {
						clear(
							germanCopy(
								"The report changed. Compare again.",
								"Der Bericht wurde geändert. Gleiche erneut ab.",
							),
						);
						compare.focus();
						return;
					}
					dialog.close();
					const from = difference.position + 1;
					editor
						.chain()
						.setTextSelection({
							from,
							to: from + difference.phrase.length,
						})
						.focus()
						.scrollIntoView()
						.run();
				};
				item.append(text, values, jump);
				results.append(item);
			}
		} catch {
			if (!active(id)) return;
			clear(
				germanCopy(
					"Could not compare this sheet range. Check access and try again.",
					"Der Tabellenbereich konnte nicht abgeglichen werden. Prüfe den Zugriff und versuche es erneut.",
				),
			);
		}
		updateInputs();
		compare.focus();
	};

	async function show(recheck = false) {
		const id = ++request;
		const saved = source();
		rangeInput.value = saved?.range ?? "";
		file.replaceChildren(new Option(filePrompt, ""));
		tab.replaceChildren(new Option(tabPrompt, ""));
		clear(
			germanCopy("Loading sheet files…", "Tabellendateien werden geladen…"),
		);
		updateInputs(true);
		dialog.showModal();
		try {
			const files =
				await bridge.call<{ id: string; title: string }[]>(
					"doc.figures.sheets",
				);
			if (!active(id)) return;
			file.append(...files.map(({ id, title }) => new Option(title, id)));
			if (saved) {
				file.value = saved.outputId;
				if (!file.value) {
					clear(unavailable);
					updateInputs();
					return;
				}
				const selected = await loadTabs(saved.sheetId);
				if (selected && recheck) form.requestSubmit();
				return;
			}
			clear(
				files.length
					? ""
					: germanCopy(
							"There are no sheet files in this workspace.",
							"In diesem Workspace gibt es keine Tabellendateien.",
						),
			);
			updateInputs();
			if (files.length) file.focus();
		} catch {
			if (!active(id)) return;
			clear(
				germanCopy(
					"Could not list sheet files. Close and try again.",
					"Tabellendateien konnten nicht geladen werden. Schließe das Fenster und versuche es erneut.",
				),
			);
		}
	}
	const reminder = document.createElement("dialog");
	reminder.className = "doc-figures";
	reminder.setAttribute("aria-labelledby", "doc-recheck-title");
	reminder.innerHTML = editorChrome(
		`<h2 id="doc-recheck-title">Before PDF preview</h2><p></p>
		<form method="dialog"><div class="doc-figures-actions"><button value="cancel">Cancel</button>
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
			if (dialog.open || reminder.open) return false;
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
				: unavailable;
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
			if (dialog.open) dialog.close();
			dialog.remove();
		},
	};
}
