import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { OS_SHEET_MAX_COLUMNS } from "@tedix/api-contract/utils/os-output-limits";
import type { DateOrder } from "@tedix/api-contract/utils/workbook-dates";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { germanCopy as copy } from "@/shared/os-copy-de";
import {
	appendCleanupColumns,
	type ConversionFormat,
	conversionSourceLabel as sourceLabel,
	planColumnConversion,
} from "@tedix/api-contract/utils/sheet-column-conversion";
import { planSheetCleanup } from "./sheet-cleanup-plan";
import type { MenusContext } from "./sheet-menu-context";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	return node;
}

function selectField(label: string, choices: [string, string][]) {
	const select = element("select");
	select.setAttribute("aria-label", label);
	for (const [value, text] of choices) select.add(new Option(text, value));
	const field = element("label", label);
	field.append(select);
	return { field, select };
}

function button(text: string) {
	const control = element("button", text);
	control.type = "button";
	return control;
}

const conversionFormats = (): [ConversionFormat, string][] => [
	["de-DE", copy("German amount (1.234,56)", "Deutscher Betrag (1.234,56)")],
	["en-US", copy("US amount (1,234.56)", "US-Betrag (1,234.56)")],
	["dmy", copy("Date · day/month/year", "Datum · Tag/Monat/Jahr")],
	["mdy", copy("Date · month/day/year", "Datum · Monat/Tag/Jahr")],
	["ymd", copy("Date · year-month-day", "Datum · Jahr-Monat-Tag")],
];

function showConversionRows(
	rows: ReturnType<typeof planColumnConversion>,
	numberContext: MenusContext["state"]["numberContext"],
) {
	const issues = {
		blank: copy("blank", "leer"),
		ambiguous: copy("ambiguous", "mehrdeutig"),
		invalid: copy(
			"invalid or unsupported value",
			"ungültiger oder nicht unterstützter Wert",
		),
		format: copy(
			"does not match the chosen format",
			"passt nicht zum gewählten Format",
		),
		leadingZero: copy("leading zeros", "führende Nullen"),
	};
	const details = element("details");
	const summary = element(
		"summary",
		copy("See row-by-row preview", "Vorschau nach Zeile anzeigen"),
	);
	const list = element("div");
	const more = button(copy("Show more rows", "Mehr Zeilen anzeigen"));
	details.append(summary, list, more);
	let shown = 0;
	const showMore = () => {
		for (const { row, text, issue, cell } of rows.slice(shown, shown + 50)) {
			const original = text || copy("(blank)", "(leer)");
			const result = issue
				? copy(`${issues[issue]} — kept`, `${issues[issue]} — beibehalten`)
				: formatWorkbookNumber(cell, numberContext);
			list.append(
				element(
					"p",
					copy(
						`Row ${row + 1}: ${original} → ${result}`,
						`Zeile ${row + 1}: ${original} → ${result}`,
					),
				),
			);
		}
		shown += 50;
		more.hidden = shown >= rows.length;
	};
	details.ontoggle = () => {
		if (details.open && !shown) showMore();
	};
	more.onclick = showMore;
	return details;
}

export function openSheetCleanup(ctx: MenusContext) {
	if (!ctx.editable()) return;
	ctx.commitCell();
	ctx.commitFormula();
	const source = ctx.sheet();
	const dialog = element("dialog");
	dialog.className = "sheet-cleanup";
	dialog.setAttribute("aria-labelledby", "sheet-cleanup-title");
	const title = element("h2", copy("Clean up columns", "Spalten bereinigen"));
	title.id = "sheet-cleanup-title";
	const description = element(
		"p",
		copy(
			"Choose any columns to clean on this editable sheet. Results go in new columns. Source values and rows stay as they are.",
			"Wähle Spalten zur Bereinigung aus. Die Ergebnisse stehen in neuen Spalten. Vorhandene Werte und Zeilen bleiben erhalten.",
		),
	);
	const columns: [string, string][] = source.columns.map(({ id }, index) => [
		id,
		sourceLabel(source, index, false),
	]);
	columns.unshift(["", copy("Skip", "Überspringen")]);
	const name = selectField(
		copy("Full name column", "Spalte mit vollständigem Namen"),
		columns,
	);
	const date = selectField(
		copy("Date text column", "Spalte mit Datumstext"),
		columns,
	);
	const blank = selectField(
		copy("Column to check for blanks", "Spalte auf leere Zellen prüfen"),
		columns,
	);
	const key = selectField(
		copy("Duplicate key column", "Schlüsselspalte für Duplikate"),
		columns,
	);
	const locale = selectField(
		copy("Input date order", "Reihenfolge im Eingabedatum"),
		[
			["", copy("Choose an order", "Reihenfolge auswählen")],
			["mdy", copy("US: month/day/year", "USA: Monat/Tag/Jahr")],
			[
				"dmy",
				copy(
					"UK / Europe: day/month/year",
					"Großbritannien / Europa: Tag/Monat/Jahr",
				),
			],
		],
	);
	const format = selectField(
		copy("Output date format", "Ausgabedatumsformat"),
		[
			["ymd", "YYYY-MM-DD"],
			["dmy", "DD/MM/YYYY"],
			["mdy", "MM/DD/YYYY"],
		],
	);
	const header = element("input");
	header.type = "checkbox";
	const headerLabel = element("label");
	headerLabel.append(
		header,
		copy("First row contains headers", "Erste Zeile enthält Überschriften"),
	);
	const setup = element("div");
	setup.className = "cleanup-fields";
	setup.append(
		headerLabel,
		name.field,
		date.field,
		locale.field,
		format.field,
		blank.field,
		key.field,
	);

	const conversions: {
		column: ReturnType<typeof selectField>;
		format: ReturnType<typeof selectField>;
	}[] = [];
	const inputFormats = new Map(conversionFormats());
	const conversionFields = element("div");
	const conversionHelp = element(
		"p",
		copy(
			"Amounts accept € and the currency codes EUR, USD, GBP and CHF. A number without a currency stays a plain number.",
			"Beträge unterstützen € und die Währungscodes EUR, USD, GBP und CHF. Eine Zahl ohne Währung bleibt eine Zahl.",
		),
	);
	conversionHelp.hidden = true;
	const addConversion = button(
		copy(
			"Convert an amount or date column",
			"Betrags- oder Datumsspalte umwandeln",
		),
	);
	const refreshLabels = (select: HTMLSelectElement) => {
		for (let index = 0; index < source.columns.length; index += 1)
			select.options[index + 1]!.text = sourceLabel(
				source,
				index,
				header.checked,
			);
	};
	addConversion.onclick = () => {
		const column = selectField(
			copy("Column to convert", "Spalte zum Umwandeln"),
			columns,
		);
		const format = selectField(copy("Input format", "Eingabeformat"), [
			["", copy("Choose a format", "Format auswählen")],
			...inputFormats,
		]);
		const configuration = { column, format };
		const fields = element("div");
		fields.className = "cleanup-fields";
		const remove = button(copy("Remove conversion", "Umwandlung entfernen"));
		remove.onclick = () => {
			conversions.splice(conversions.indexOf(configuration), 1);
			fields.remove();
			conversionHelp.hidden = !conversions.length;
			resetPreview();
			addConversion.focus();
		};
		refreshLabels(column.select);
		conversions.push(configuration);
		conversionHelp.hidden = false;
		fields.append(column.field, format.field, remove);
		conversionFields.append(fields);
		resetPreview();
		column.select.focus();
	};

	const review = element("section");
	const status = element("p");
	status.setAttribute("role", "status");
	const preview = button(copy("Preview cleanup", "Vorschau anzeigen"));
	const apply = button(copy("Apply cleanup", "Bereinigung anwenden"));
	const cancel = button(copy("Cancel", "Abbrechen"));
	const footer = element("footer");
	footer.append(cancel, preview, apply);
	dialog.append(
		title,
		description,
		setup,
		conversionFields,
		addConversion,
		conversionHelp,
		status,
		review,
		footer,
	);
	ctx.root.append(dialog);
	function resetPreview() {
		locale.field.hidden = format.field.hidden = !date.select.value;
		apply.disabled = true;
		apply.onclick = null;
		status.textContent = "";
		review.replaceChildren();
	}
	function report(message: string) {
		status.textContent = message;
		status.scrollIntoView({ block: "nearest" });
	}
	setup.onchange = resetPreview;
	conversionFields.onchange = resetPreview;
	resetPreview();
	header.onchange = () => {
		for (const { select } of [
			name,
			date,
			blank,
			key,
			...conversions.map(({ column }) => column),
		])
			refreshLabels(select);
	};
	cancel.onclick = () => dialog.close();
	dialog.addEventListener(
		"close",
		() => {
			dialog.remove();
			ctx.q("#more").focus({ preventScroll: true });
		},
		{ once: true },
	);
	preview.onclick = () => {
		resetPreview();
		if (!ctx.editable() || ctx.sheet().id !== source.id) {
			report(
				copy(
					"This sheet is no longer editable here.",
					"Dieses Blatt kann hier nicht mehr bearbeitet werden.",
				),
			);
			return;
		}
		const current = ctx.sheet();
		const snapshot = JSON.stringify(current);
		const column = (select: HTMLSelectElement) =>
			select.value
				? current.columns.findIndex(({ id }) => id === select.value)
				: undefined;
		const nameColumn = column(name.select);
		const dateColumn = column(date.select);
		const blankColumn = column(blank.select);
		const keyColumn = column(key.select);
		const configured = conversions.map(({ column: field, format }) => ({
			index: column(field.select),
			format: format.select.value as ConversionFormat | "",
		}));
		if (
			configured.some(({ index, format }) => index === undefined || !format)
		) {
			report(
				copy(
					"Choose a column and an input format for each conversion.",
					"Wähle für jede Umwandlung eine Spalte und ein Eingabeformat.",
				),
			);
			return;
		}
		const selected = [nameColumn, dateColumn, blankColumn, keyColumn].filter(
			(index) => index !== undefined,
		);
		const conversionColumns = configured.map(({ index }) => index);
		if (selected.includes(-1) || conversionColumns.includes(-1)) {
			report(
				copy(
					"A chosen column was removed. Close and reopen cleanup.",
					"Eine ausgewählte Spalte wurde entfernt. Öffne die Bereinigung erneut.",
				),
			);
			return;
		}
		if (
			(!selected.length && !configured.length) ||
			(dateColumn !== undefined && !locale.select.value)
		) {
			report(
				copy(
					"Choose at least one column and an input date order if cleaning dates.",
					"Wähle mindestens eine Spalte und bei Datumswerten die Eingabereihenfolge.",
				),
			);
			return;
		}
		if (new Set(conversionColumns).size !== configured.length) {
			report(
				copy(
					"Choose only one input format per column.",
					"Wähle nur ein Eingabeformat pro Spalte.",
				),
			);
			return;
		}
		if (
			current.columns.length +
				selected.length +
				configured.length +
				Number(nameColumn !== undefined) >
			OS_SHEET_MAX_COLUMNS
		) {
			report(
				copy(
					"There is not enough room for the result columns.",
					"Es gibt nicht genug Platz für die Ergebnisspalten.",
				),
			);
			return;
		}
		const skipFirstRow = header.checked;
		const plan = planSheetCleanup(current, {
			nameColumn,
			dateColumn,
			blankColumn,
			keyColumn,
			dateOrder: locale.select.value as DateOrder,
			dateFormat: format.select.value as DateOrder,
			skipFirstRow,
		});
		const output: Parameters<typeof appendCleanupColumns>[1] = [];
		const chosenDates = new Map(plan.dates);
		const markedRows = new Map<number, string>();
		const updateApply = () => {
			apply.disabled = !output.some(({ values }) => values.size);
		};
		const section = (heading: string, detail: string) => {
			const block = element("div");
			block.append(element("h3", heading), element("p", detail));
			review.append(block);
			return block;
		};
		for (const { index, format } of configured) {
			if (index === undefined || !format) continue;
			const rows = planColumnConversion(current, index, format, skipFirstRow);
			const values = new Map(
				rows.flatMap(({ row, cell }) => (cell ? [[row, cell] as const] : [])),
			);
			const heading = sourceLabel(current, index, skipFirstRow);
			const chosenFormat = inputFormats.get(format);
			const kept = rows.length - values.size;
			const block = section(
				`${heading} · ${chosenFormat}`,
				copy(
					`${values.size} ready to convert; ${kept} kept as entered. Results use the sheet’s display locale.`,
					`${values.size} werden umgewandelt; ${kept} bleiben unverändert. Ergebnisse folgen der Anzeige-Sprache des Blatts.`,
				),
			);
			if (rows.length)
				block.append(showConversionRows(rows, ctx.state.numberContext));
			if (values.size) {
				output.push({
					label: heading.slice(0, 185) + copy(": converted", ": umgewandelt"),
					values,
				});
			}
		}
		if (nameColumn !== undefined) {
			const block = section(
				copy(
					`${plan.names.size} names ready to split; ${plan.nameReview.length} left as entered`,
					`${plan.names.size} Namen werden getrennt; ${plan.nameReview.length} bleiben unverändert`,
				),
				copy(
					"The first word and the rest go in separate columns. Single words and names with commas are left for manual review.",
					"Das erste Wort und der Rest kommen in getrennte Spalten. Einzelne Wörter und Namen mit Komma bleiben zur manuellen Prüfung.",
				),
			);
			output.push(
				{
					label: copy("Name: first word", "Name: erstes Wort"),
					values: new Map(
						[...plan.names].map(([row, parts]) => [row, parts[0]]),
					),
				},
				{
					label: copy("Name: rest", "Name: Rest"),
					values: new Map(
						[...plan.names].map(([row, parts]) => [row, parts[1]]),
					),
				},
			);
			if (plan.nameReview.length) {
				const list = element("details");
				list.append(
					element(
						"summary",
						copy("See names left as entered", "Unveränderte Namen anzeigen"),
					),
				);
				for (const { row, text } of plan.nameReview)
					list.append(
						element(
							"p",
							copy(`Row ${row + 1}: ${text}`, `Zeile ${row + 1}: ${text}`),
						),
					);
				block.append(list);
			}
		}
		if (dateColumn !== undefined) {
			const block = section(
				copy(
					`${plan.dates.size} dates ready to format; ${plan.dateReview.length} to review`,
					`${plan.dates.size} Datumswerte werden formatiert; ${plan.dateReview.length} brauchen Prüfung`,
				),
				copy(
					"Numeric dates need a four-digit year. When both orders are possible, your preferred order is listed first. Choose per row or leave it unresolved.",
					"Numerische Daten brauchen ein vierstelliges Jahr. Sind beide Reihenfolgen möglich, steht deine bevorzugte zuerst. Wähle pro Zeile oder lass sie offen.",
				),
			);
			const unresolved = element("details");
			unresolved.append(
				element("summary", copy("Review dates", "Datumswerte prüfen")),
			);
			for (const { row, text, choices } of plan.dateReview) {
				const label = copy(
					`Row ${row + 1}: ${text}`,
					`Zeile ${row + 1}: ${text}`,
				);
				if (!choices.length) {
					unresolved.append(
						element("p", label + copy(" — unreadable", " — nicht lesbar")),
					);
					continue;
				}
				const choice = selectField(label, [
					["", copy("Leave unresolved", "Offen lassen")],
					...choices.map((value): [string, string] => [value, value]),
				]);
				choice.select.onchange = () => {
					if (choice.select.value) chosenDates.set(row, choice.select.value);
					else chosenDates.delete(row);
					updateApply();
				};
				unresolved.append(choice.field);
			}
			if (plan.dateReview.length) block.append(unresolved);
			output.push({
				label: copy("Normalized date", "Vereinheitlichtes Datum"),
				values: chosenDates,
			});
		}
		if (blankColumn !== undefined) {
			const block = section(
				copy(
					`${plan.blanks.size} blanks to mark`,
					`${plan.blanks.size} leere Zellen werden markiert`,
				),
				copy(
					"Empty or whitespace-only values are flagged in a new column. Nothing is filled in.",
					"Leere Werte oder Werte mit nur Leerzeichen werden in einer neuen Spalte markiert und nicht ausgefüllt.",
				),
			);
			if (plan.blanks.size) {
				const rows = [...plan.blanks];
				const details = element("details");
				const list = element("div");
				const more = button(copy("Show more rows", "Mehr Zeilen anzeigen"));
				details.append(
					element(
						"summary",
						copy("See rows with blanks", "Zeilen mit leeren Zellen anzeigen"),
					),
					list,
					more,
				);
				let shown = 0;
				const showMore = () => {
					for (const row of rows.slice(shown, shown + 50))
						list.append(
							element("p", copy(`Row ${row + 1}`, `Zeile ${row + 1}`)),
						);
					shown += 50;
					more.hidden = shown >= rows.length;
				};
				details.ontoggle = () => {
					if (details.open && !shown) showMore();
				};
				more.onclick = showMore;
				block.append(details);
			}
			output.push({
				label: copy("Blank check", "Prüfung auf leere Werte"),
				values: new Map(
					[...plan.blanks].map((row) => [row, copy("Blank", "Leer")]),
				),
			});
		}
		if (keyColumn !== undefined) {
			const rows = plan.groups.reduce(
				(total, group) => total + group.rows.length,
				0,
			);
			const block = section(
				copy(
					`${plan.groups.length} duplicate groups across ${rows} rows`,
					`${plan.groups.length} Duplikatgruppen in ${rows} Zeilen`,
				),
				copy(
					"Keys ignore surrounding spaces and letter case. Blank keys are skipped. Mark the groups you want to flag; no rows are removed.",
					"Leerzeichen am Rand und Groß-/Kleinschreibung werden ignoriert. Leere Schlüssel werden übersprungen. Wähle die zu markierenden Gruppen aus; keine Zeilen werden gelöscht.",
				),
			);
			for (const [index, group] of plan.groups.entries()) {
				const check = element("input");
				check.type = "checkbox";
				const label = element("label");
				label.append(
					check,
					copy(
						`Mark ${group.key} (rows ${group.rows.map((row) => row + 1).join(", ")})`,
						`${group.key} markieren (Zeilen ${group.rows.map((row) => row + 1).join(", ")})`,
					),
				);
				check.onchange = () => {
					for (const row of group.rows) {
						if (check.checked)
							markedRows.set(
								row,
								copy(`Group ${index + 1}`, `Gruppe ${index + 1}`),
							);
						else markedRows.delete(row);
					}
					updateApply();
				};
				block.append(label);
			}
			output.push({
				label: copy("Duplicate group", "Duplikatgruppe"),
				values: markedRows,
			});
		}
		updateApply();
		report(
			copy(
				`${plan.rowCount} rows checked. Nothing has changed.`,
				`${plan.rowCount} Zeilen geprüft. Es wurde noch nichts geändert.`,
			),
		);
		apply.onclick = () => {
			if (!ctx.editable() || JSON.stringify(ctx.sheet()) !== snapshot) {
				resetPreview();
				report(
					copy(
						"The sheet changed. Preview again before applying.",
						"Das Blatt wurde geändert. Erstelle vor dem Anwenden eine neue Vorschau.",
					),
				);
				return;
			}
			ctx.workbook((workbook) => ({
				...workbook,
				sheets: workbook.sheets.map((sheet) =>
					sheet.id === current.id
						? appendCleanupColumns(sheet, output, skipFirstRow, ctx.blankColumn)
						: sheet,
				),
			}));
			dialog.close();
			ctx.note(
				copy(
					"Cleanup applied. Use Undo to take it back in one step.",
					"Bereinigung angewendet. Rückgängig nimmt alles in einem Schritt zurück.",
				),
			);
		};
	};
	dialog.showModal();
}
