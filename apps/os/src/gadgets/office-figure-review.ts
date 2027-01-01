import { OS_SLIDE_TABLE_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import {
	parseWorkbookRange,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { germanCopy } from "@/shared/os-copy-de";
import type { DocFigureRange } from "../lib/doc-figure-claims";
import { compareReportFigures } from "../lib/report-figures";
import { editorChrome } from "./editor-locale";

export type FigureSelection = {
	outputId: string;
	sheetId: string;
	range: string;
};
type SavedRange = FigureSelection & { revisionId: string };
export type FigureSource = SavedRange & { additional?: SavedRange[] };
const sameRange = (a: FigureSelection, b: FigureSelection) =>
	a.outputId === b.outputId && a.sheetId === b.sheetId && a.range === b.range;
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
	options: {
		source: () => FigureSource | undefined;
		remember: (source: FigureSource) => void;
		instructions: string;
		changedMessage: string;
	} & (
		| {
				namespace: "doc.figures";
				render: (
					ranges: DocFigureRange[],
					results: HTMLUListElement,
					close: () => void,
				) => { summary: string; matches: boolean };
		  }
		| {
				namespace: "slides.figures";
				describe: (difference: D, cell: string) => string;
				jumpLabel: (difference: D) => string;
				scan: (rows: string[][]) => {
					checked: number;
					differences: D[];
					current: () => boolean;
					jump: (difference: D) => void;
				};
		  }
	),
) {
	const { namespace, source, remember, instructions, changedMessage } = options;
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
			${namespace === "doc.figures" ? '<ul aria-label="Additional ranges"></ul>' : ""}
			<div class="office-figures-actions">
				${namespace === "doc.figures" ? '<button type="button" name="add">Add this range</button>' : ""}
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
			"Add this range": "Diesen Bereich hinzufügen",
			"Additional ranges": "Weitere Bereiche",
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
	const results = dialog.querySelector<HTMLUListElement>(":scope > ul")!;
	const changed = document.createElement("p");
	changed.hidden = true;
	status.before(changed);
	const additionalList = form.querySelector("ul");
	const add = form.querySelector<HTMLButtonElement>("[name=add]");
	let additional: FigureSelection[] = [];
	let files: { id: string; title: string }[] = [];
	const tabNames = new Map<string, Map<string, string>>();
	const listTabs = async (id: string) => {
		const tabs = await bridge.call<{ id: string; name: string }[]>(
			`${namespace}.tabs`,
			id,
		);
		tabNames.set(id, new Map(tabs.map(({ id, name }) => [id, name])));
		return tabs;
	};
	function renderAdditional() {
		additionalList?.replaceChildren(
			...additional.map((selection, index) => {
				const item = document.createElement("li");
				const title = files.find(({ id }) => id === selection.outputId)?.title;
				const name = tabNames.get(selection.outputId)?.get(selection.sheetId);
				item.textContent = title
					? [title, name, selection.range].filter(Boolean).join(" · ")
					: unavailable;
				const remove = document.createElement("button");
				remove.type = "button";
				remove.textContent = germanCopy("Remove range", "Bereich entfernen");
				remove.onclick = () => {
					additional.splice(index, 1);
					clear();
					renderAdditional();
					updateInputs();
					rangeInput.focus();
				};
				item.append(remove);
				return item;
			}),
		);
	}
	const filePrompt = germanCopy("Choose a sheet file", "Tabellendatei wählen");
	const tabPrompt = germanCopy("Choose a tab", "Tabellenblatt wählen");
	const unavailable = unavailableFigureRange();
	const readRange = (
		{ outputId, sheetId, range }: FigureSelection,
		detail = false,
	) =>
		bridge.call<{
			rows: string[][];
			revisionId: string;
			detail?: DocFigureRange;
			pivot?: { omittedRows: number };
		}>(`${namespace}.${detail ? "review" : "check"}`, {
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
		changed.hidden = true;
	};
	dialog.onclose = () => {
		if (!dialog.open) clear();
	};
	const updateInputs = (busy = false) => {
		file.disabled = busy || file.options.length < 2;
		tab.disabled = busy || tab.options.length < 2;
		rangeInput.disabled = busy;
		compare.disabled = busy || !file.value || !tab.value;
		if (add) add.disabled = compare.disabled || additional.length >= 11;
		for (const button of additionalList?.querySelectorAll("button") ?? [])
			button.disabled = busy;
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
			const tabs = await listTabs(file.value);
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
	function selectedRange() {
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
		return {
			range,
			selection: {
				outputId: file.value,
				sheetId: tab.value,
				range: workbookRangeText(range),
			},
		};
	}
	if (add)
		add.onclick = () => {
			const selected = selectedRange();
			if (
				!selected ||
				additional.some((range) => sameRange(range, selected.selection))
			)
				return;
			additional.push(selected.selection);
			clear();
			renderAdditional();
			updateInputs();
			file.focus();
		};
	form.onsubmit = async (event) => {
		event.preventDefault();
		if (compare.disabled) return;
		const selected = selectedRange();
		if (!selected) return;
		const { range, selection } = selected;
		const id = ++request;
		clear(germanCopy("Checking figures…", "Zahlen werden abgeglichen…"));
		updateInputs(true);
		try {
			if (options.namespace === "doc.figures") {
				const selections = [
					selection,
					...additional.filter((entry) => !sameRange(entry, selection)),
				];
				const reads = await Promise.all(
					selections.map((entry) => readRange(entry, true)),
				);
				if (!active(id)) return;
				const details = reads.map(({ detail }) => {
					if (!detail) throw new Error("Sheet details unavailable");
					return detail;
				});
				// Ranges from the same file must describe the same saved workbook.
				const inconsistent = selections.some((entry, index) =>
					selections.some(
						(other, at) =>
							other.outputId === entry.outputId &&
							reads[index]!.revisionId !== reads[at]!.revisionId,
					),
				);
				if (inconsistent) {
					clear(
						germanCopy(
							"A source sheet changed during the check. Compare again.",
							"Eine Tabelle wurde während des Abgleichs geändert. Gleiche erneut ab.",
						),
					);
					return;
				}
				const saved = source();
				const previous = saved ? [saved, ...(saved.additional ?? [])] : [];
				const updated = selections.map((entry, index) => ({
					...entry,
					revisionId: reads[index]!.revisionId,
				}));
				const [primary, ...others] = updated;
				const { summary, matches } = options.render(details, results, () =>
					dialog.close(),
				);
				status.textContent = summary;
				const excluded = reads.some(({ pivot }) => !!pivot?.omittedRows);
				const changedPivot = reads.some(
					({ pivot, revisionId }, index) =>
						pivot &&
						previous.some(
							(old) =>
								sameRange(old, selections[index]!) &&
								old.revisionId !== revisionId,
						),
				);
				if (!saved || (!excluded && (!changedPivot || matches)))
					remember({
						...primary!,
						...(others.length ? { additional: others } : {}),
					});
				if (excluded) {
					changed.textContent = germanCopy(
						"Needs review: there are rows outside a pivot’s source range.",
						"Prüfung nötig: Zeilen liegen außerhalb des Quellbereichs einer Pivot-Tabelle.",
					);
					changed.hidden = false;
				} else if (
					updated.some((entry) =>
						previous.some(
							(old) =>
								sameRange(old, entry) && old.revisionId !== entry.revisionId,
						),
					)
				) {
					changed.textContent = germanCopy(
						"A source sheet changed since the last check. These results use the latest values.",
						"Eine Tabelle wurde seit dem letzten Abgleich geändert. Diese Ergebnisse verwenden die aktuellen Werte.",
					);
					changed.hidden = false;
				}
				return;
			}
			const { rows, revisionId } = await readRange(selection);
			if (!active(id)) return;
			const review = options.scan(rows);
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
				values.textContent = options.describe(difference, cell);
				const jump = document.createElement("button");
				jump.type = "button";
				jump.textContent = options.jumpLabel(difference);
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
		} finally {
			if (active(id)) {
				updateInputs();
				compare.focus();
			}
		}
	};

	async function show(recheck = false) {
		const id = ++request;
		const saved = source();
		additional = [...(saved?.additional ?? [])];
		additionalList?.replaceChildren();
		tabNames.clear();
		rangeInput.value = saved?.range ?? "";
		file.replaceChildren(new Option(filePrompt, ""));
		tab.replaceChildren(new Option(tabPrompt, ""));
		clear(
			germanCopy("Loading sheet files…", "Tabellendateien werden geladen…"),
		);
		updateInputs(true);
		dialog.showModal();
		try {
			files = await bridge.call<{ id: string; title: string }[]>(
				`${namespace}.sheets`,
			);
			if (!active(id)) return;
			file.append(...files.map(({ id, title }) => new Option(title, id)));
			if (saved) {
				await Promise.all(
					[...new Set(additional.map(({ outputId }) => outputId))].map(
						(outputId) =>
							files.some(({ id }) => id === outputId)
								? listTabs(outputId).catch(() => undefined)
								: undefined,
					),
				);
				if (!active(id)) return;
				renderAdditional();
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
