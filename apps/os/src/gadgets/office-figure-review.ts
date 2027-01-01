import { OS_SLIDE_TABLE_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import {
	parseWorkbookRange,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { germanCopy } from "@/shared/os-copy-de";
import { compareReportFigures } from "../lib/report-figures";
import { editorChrome } from "./editor-locale";

export type FigureSource = {
	outputId: string;
	sheetId: string;
	range: string;
	revisionId: string;
};
type Difference = ReturnType<
	typeof compareReportFigures
>["differences"][number];

export const unavailableFigureRange = () =>
	germanCopy(
		"You can’t access the saved sheet range. No sheet values are shown.",
		"Kein Zugriff auf den gespeicherten Tabellenbereich. Es werden keine Tabellenwerte angezeigt.",
	);

export function mountFigureReview<D extends Difference>(
	root: HTMLElement,
	bridge: { call<T>(method: string, args?: unknown): Promise<T> },
	{
		namespace,
		source,
		remember,
		instructions,
		changedMessage,
		describe,
		jumpLabel,
		scan,
	}: {
		namespace: "doc.figures" | "slides.figures";
		source: () => FigureSource | undefined;
		remember: (source: FigureSource) => void;
		instructions: string;
		changedMessage: string;
		describe: (difference: D, cell: string) => string;
		jumpLabel: (difference: D) => string;
		scan: (rows: string[][]) => {
			checked: number;
			differences: D[];
			current: () => boolean;
			jump: (difference: D) => void;
		};
	},
) {
	const dialog = document.createElement("dialog");
	dialog.className = "office-figures";
	dialog.setAttribute("aria-labelledby", "office-figures-title");
	dialog.innerHTML = editorChrome(
		`<h2 id="office-figures-title">Check figures against a sheet</h2>
		<p></p>
		<form>
			<label>Sheet file <select name="file"></select></label>
			<label>Sheet tab <select name="tab"></select></label>
			<label>Label and number range <input name="range" placeholder="A1:B10" maxlength="32" required></label>
			<small>Use two columns: label on the left, plain number on the right. Up to 20 rows.</small>
			<div class="office-figures-actions">
				<button type="button" name="close">Close</button>
				<button type="submit">Compare figures</button>
			</div>
		</form>
		<p role="status"></p><ul></ul>`,
		{
			"Check figures against a sheet": "Zahlen mit einer Tabelle abgleichen",
			"Sheet file": "Tabellendatei",
			"Sheet tab": "Tabellenblatt",
			"Label and number range": "Bereich mit Bezeichnungen und Zahlen",
			"Use two columns: label on the left, plain number on the right. Up to 20 rows.":
				"Nutze bis zu 20 Zeilen: links die Bezeichnung, rechts die Zahl (Dezimalpunkt).",
			Close: "Schließen",
			"Compare figures": "Zahlen abgleichen",
		},
	);
	dialog.querySelector("p")!.textContent = instructions;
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
	const unavailable = unavailableFigureRange();
	const readRange = ({
		outputId,
		sheetId,
		range,
	}: Omit<FigureSource, "revisionId">) =>
		bridge.call<{ rows: string[][]; revisionId: string }>(
			`${namespace}.check`,
			{
				kind: "table",
				outputId,
				sheetId,
				range,
			},
		);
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
				`${namespace}.tabs`,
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
			const review = scan(rows);
			const { checked, differences } = review;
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
				values.textContent = describe(difference, cell);
				const jump = document.createElement("button");
				jump.type = "button";
				jump.textContent = jumpLabel(difference);
				jump.onclick = () => {
					if (!review.current()) {
						clear(changedMessage);
						compare.focus();
						return;
					}
					dialog.close();
					review.jump(difference);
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
			const files = await bridge.call<{ id: string; title: string }[]>(
				`${namespace}.sheets`,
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
	return {
		show,
		readRange,
		isOpen: () => dialog.open,
		stop() {
			++request;
			if (dialog.open) dialog.close();
			dialog.remove();
		},
	};
}
