import {
	type RowRanges,
	rowRangeText,
	type SheetChange,
	type SheetFilterRule,
} from "@tedix/api-contract/utils/sheet-changes";
import { formatDateTime } from "@/lib/time";
import { germanCopy, isGermanOsLocale } from "@/shared/os-copy-de";

const day = (iso: string) =>
	formatDateTime(
		Date.parse(iso),
		{ timeZone: "UTC", dateStyle: "long" },
		isGermanOsLocale() ? "de-DE" : "en-GB",
	);

const listed = (parts: string[], type: "conjunction" | "disjunction") =>
	new Intl.ListFormat(isGermanOsLocale() ? "de-DE" : "en-GB", { type }).format(
		parts,
	);

function ruleWords(rule: SheetFilterRule): string {
	const { column } = rule;
	if (rule.kind === "dateBefore")
		return germanCopy(
			`${column} is before ${day(rule.day)}`,
			`${column} vor dem ${day(rule.day)} liegt`,
		);
	if (rule.kind === "dateMonth") {
		const month = formatDateTime(
			Date.parse(`${rule.month}-01`),
			{ timeZone: "UTC", month: "long", year: "numeric" },
			isGermanOsLocale() ? "de-DE" : "en-GB",
		);
		return germanCopy(
			`${column} is in ${month}`,
			`${column} im ${month} liegt`,
		);
	}
	if (rule.kind === "dateRange")
		return germanCopy(
			`${column} is from ${day(rule.start)} through ${day(rule.end)}`,
			`${column} vom ${day(rule.start)} bis einschließlich ${day(rule.end)} liegt`,
		);
	if (rule.kind === "openBalance")
		return germanCopy(
			`${column} is more than ${rule.paidColumn ?? "0"}`,
			`${column} größer als ${rule.paidColumn ?? "0"} ist`,
		);
	const values = rule.values.map(
		(value) => value ?? germanCopy("empty", "leer"),
	);
	if (rule.more)
		values.push(
			germanCopy(
				`one of ${rule.more} more values`,
				`einer von ${rule.more} weiteren Werten`,
			),
		);
	if (!values.length)
		return germanCopy(
			`${column} has one of the chosen values (none is chosen)`,
			`${column} einen ausgewählten Wert hat (keiner ist ausgewählt)`,
		);
	return germanCopy(
		`${column} is ${listed(values, "disjunction")}`,
		`${column} ${listed(values, "disjunction")} ist`,
	);
}

/** Rules apply together; a comma keeps "A or B" inside its own rule. */
function rulesWords(rules: SheetFilterRule[]): string {
	const several = rules.some(
		(rule) => rule.kind === "values" && rule.values.length > 1,
	);
	const words = rules.map(ruleWords);
	return several
		? words.join(germanCopy(", and ", ", und "))
		: listed(words, "conjunction");
}

function rowsWords(rows: RowRanges): string {
	const shown = rows.ranges.reduce(
		(count, [first, last]) => count + last - first + 1,
		0,
	);
	const text = rowRangeText(rows, germanCopy("and", "und"));
	const more = rows.count - shown;
	const words = more
		? germanCopy(`${text}, and ${more} more`, `${text} und ${more} weitere`)
		: text;
	return rows.count === 1
		? germanCopy(`Row ${words}`, `Zeile ${words}`)
		: germanCopy(`Rows ${words}`, `Zeilen ${words}`);
}

function filterWords(change: Extract<SheetChange, { kind: "filter" }>): string {
	const { rules, was, range, keepsRows, staysVisible, hiddenUnread } = change;
	const one = (rows: RowRanges) => rows.count === 1;
	const scope =
		range && range[0] <= range[1]
			? rowsWords({ count: range[1] - range[0] + 1, ranges: [range] })
			: undefined;
	return [
		rules === null
			? germanCopy(
					"Remove the filter. The rows it hid show again.",
					"Filter entfernen. Die ausgeblendeten Zeilen sind wieder sichtbar.",
				)
			: rules.length
				? germanCopy(
						`Show only rows where ${rulesWords(rules)}.`,
						`Nur Zeilen anzeigen, in denen ${rulesWords(rules)}.`,
					)
				: germanCopy(
						"Turn on a filter without a rule. It hides no rows.",
						"Einen Filter ohne Regel einschalten. Er blendet keine Zeilen aus.",
					),
		range &&
			(scope
				? germanCopy(
						`Filter range: ${scope}. The filter leaves rows outside that range visible.`,
						`Filterbereich: ${scope}. Der Filter lässt Zeilen außerhalb dieses Bereichs sichtbar.`,
					)
				: germanCopy(
						"The filter range contains only the header. The filter leaves all rows visible.",
						"Der Filterbereich enthält nur die Kopfzeile. Der Filter lässt alle Zeilen sichtbar.",
					)),
		was?.length &&
			germanCopy(
				`The filter until now: ${rulesWords(was)}.`,
				`Der bisherige Filter: Zeilen, in denen ${rulesWords(was)}.`,
			),
		keepsRows &&
			germanCopy("No rows are deleted.", "Es werden keine Zeilen gelöscht."),
		staysVisible &&
			germanCopy(
				`${rowsWords(staysVisible)} cannot be compared, because the date is missing or cannot be read. ${one(staysVisible) ? "It stays" : "They stay"} visible, even without a match.`,
				`${rowsWords(staysVisible)} ${one(staysVisible) ? "kann" : "können"} nicht verglichen werden, weil das Datum fehlt oder nicht lesbar ist. ${one(staysVisible) ? "Sie bleibt" : "Sie bleiben"} sichtbar, auch wenn die Regel nicht zutrifft.`,
			),
		hiddenUnread &&
			germanCopy(
				`${rowsWords(hiddenUnread)} ${one(hiddenUnread) ? "is" : "are"} hidden, because the amount is missing or cannot be read.`,
				`${rowsWords(hiddenUnread)} ${one(hiddenUnread) ? "wird" : "werden"} ausgeblendet, weil der Betrag fehlt oder nicht lesbar ist.`,
			),
	]
		.filter(Boolean)
		.join(" ");
}

const TYPE_WORDS: Record<string, readonly [english: string, german: string]> = {
	text: ["text", "Text"],
	number: ["number", "Zahl"],
	date: ["date", "Datum"],
	boolean: ["yes/no value", "Ja/Nein-Wert"],
};

const SETTING_WORDS: Record<
	Extract<SheetChange, { kind: "setting" }>["setting"],
	readonly [english: string, german: string]
> = {
	activeSheetId: [
		"Another tab opens first",
		"Ein anderes Tabellenblatt öffnet zuerst",
	],
	charts: ["The charts change", "Die Diagramme ändern sich"],
	choiceLists: [
		"The lists of choices for cells change",
		"Die Auswahllisten für Zellen ändern sich",
	],
	colorRules: [
		"The rules that color cells change",
		"Die Regeln für Zellfarben ändern sich",
	],
	columnWidths: ["The column widths change", "Die Spaltenbreiten ändern sich"],
	currency: ["The currency changes", "Die Währung ändert sich"],
	dateValidation: [
		"Which columns check their dates changes",
		"Welche Spalten ihre Daten prüfen, ändert sich",
	],
	frozenColumns: [
		"The columns that stay in view while scrolling change",
		"Die fixierten Spalten ändern sich",
	],
	frozenRows: [
		"The rows that stay in view while scrolling change",
		"Die fixierten Zeilen ändern sich",
	],
	hiddenColumns: [
		"Which columns are hidden changes",
		"Die ausgeblendeten Spalten ändern sich",
	],
	hiddenRows: [
		"Which rows are hidden by hand changes",
		"Die von Hand ausgeblendeten Zeilen ändern sich",
	],
	locale: [
		"The format for numbers and dates changes",
		"Das Format für Zahlen und Daten ändert sich",
	],
	pictures: ["The pictures change", "Die Bilder ändern sich"],
	pivot: ["The pivot table changes", "Die Pivot-Tabelle ändert sich"],
	rowHeights: ["The row heights change", "Die Zeilenhöhen ändern sich"],
	sort: ["The sort order changes", "Die Sortierung ändert sich"],
	tabOrder: [
		"The order of the tabs changes",
		"Die Reihenfolge der Tabellenblätter ändert sich",
	],
	other: ["Another setting changes", "Eine weitere Einstellung ändert sich"],
};

type FormatDetail = NonNullable<
	Extract<SheetChange, { kind: "formats" }>["detail"]
>;

const FORMAT_WORDS: Record<
	FormatDetail["edits"][number]["field"],
	readonly [english: string, german: string]
> = {
	fontFamily: ["Font", "Schriftart"],
	borders: ["Borders", "Rahmen"],
	fontSize: ["Font size", "Schriftgröße"],
	bold: ["Bold", "Fett"],
	italic: ["Italic", "Kursiv"],
	underline: ["Underline", "Unterstrichen"],
	strike: ["Strikethrough", "Durchgestrichen"],
	textColor: ["Text color", "Textfarbe"],
	fillColor: ["Fill color", "Füllfarbe"],
	horizontalAlign: ["Alignment", "Ausrichtung"],
	wrap: ["Text wrapping", "Zeilenumbruch"],
	numberFormat: ["Number format", "Zahlenformat"],
	decimals: ["Decimal places", "Dezimalstellen"],
	currency: ["Currency", "Währung"],
	link: ["Link", "Link"],
	source: ["Source reference", "Quellenverweis"],
	exportColumnSpan: [
		"Merged columns on export",
		"Verbundene Spalten beim Export",
	],
	exportRowSpan: ["Merged rows on export", "Verbundene Zeilen beim Export"],
};

const FORMAT_VALUES: Record<
	string,
	readonly [english: string, german: string]
> = {
	automatic: ["Automatic", "Automatisch"],
	number: ["Number", "Zahl"],
	integer: ["Whole number", "Ganze Zahl"],
	text: ["Text", "Text"],
	datetime: ["Date and time", "Datum und Uhrzeit"],
	currency: ["Currency", "Währung"],
	percent: ["Percentage", "Prozent"],
	scientific: ["Scientific notation", "Wissenschaftliche Schreibweise"],
	date: ["Date", "Datum"],
	time: ["Time", "Uhrzeit"],
	duration: ["Duration", "Dauer"],
	left: ["Left", "Links"],
	center: ["Center", "Zentriert"],
	right: ["Right", "Rechts"],
};

function formatWords({
	field,
	before,
	after,
}: FormatDetail["edits"][number]): string {
	const name = germanCopy(...FORMAT_WORDS[field]);
	if (field === "borders" || field === "source")
		return germanCopy(`${name} changes`, `${name} geändert`);
	const value = (part: FormatDetail["edits"][number]["before"]) => {
		if (part === undefined)
			return field === "numberFormat" || field === "link"
				? germanCopy("Automatic", "Automatisch")
				: germanCopy("Default", "Standard");
		if (part === null) return germanCopy("Off", "Aus");
		if (typeof part === "boolean")
			return part ? germanCopy("On", "An") : germanCopy("Off", "Aus");
		const words =
			field === "numberFormat" || field === "horizontalAlign"
				? FORMAT_VALUES[String(part)]
				: undefined;
		return words ? germanCopy(...words) : String(part);
	};
	return `${name}: ${value(before)} → ${value(after)}`;
}

const empty = (text: string) => text || germanCopy("empty", "leer");

function changeWords(change: SheetChange): string {
	switch (change.kind) {
		case "filter":
			return filterWords(change);
		case "tabAdded":
			return germanCopy(
				`New tab “${change.name}”`,
				`Neues Tabellenblatt „${change.name}“`,
			);
		case "tabRemoved":
			return germanCopy(
				`Tab “${change.name}” is deleted`,
				`Tabellenblatt „${change.name}“ wird gelöscht`,
			);
		case "tabRenamed":
			return germanCopy(
				`Tab “${change.before}” is renamed to “${change.after}”`,
				`Tabellenblatt „${change.before}“ heißt künftig „${change.after}“`,
			);
		case "tabVisibility":
			return change.hidden
				? germanCopy(
						`Tab “${change.name}” is hidden`,
						`Tabellenblatt „${change.name}“ wird ausgeblendet`,
					)
				: germanCopy(
						`Tab “${change.name}” is shown again`,
						`Tabellenblatt „${change.name}“ wird wieder eingeblendet`,
					);
		case "rowAdded":
			return germanCopy(
				`Row ${change.row} is added: ${empty(change.text)}`,
				`Zeile ${change.row} kommt hinzu: ${empty(change.text)}`,
			);
		case "rowRemoved":
			return germanCopy(
				`Row ${change.row} is deleted: ${empty(change.text)}`,
				`Zeile ${change.row} wird gelöscht: ${empty(change.text)}`,
			);
		case "column":
			return germanCopy(
				`Name of column ${change.column}: ${empty(change.before)} → ${empty(change.after)}`,
				`Name der Spalte ${change.column}: ${empty(change.before)} → ${empty(change.after)}`,
			);
		case "cell": {
			const types = change.types?.map((type) =>
				germanCopy(...TYPE_WORDS[type]!),
			);
			return [
				`${change.cell}${change.row ? ` (${change.row})` : ""}: ${empty(change.before)} → ${empty(change.after)}`,
				types && `(${types.join(" → ")})`,
			]
				.filter(Boolean)
				.join(" ");
		}
		case "formats":
			if (change.detail)
				return `${change.detail.cell} · ${change.detail.edits.map(formatWords).join(" · ")}`;
			return change.cells === 1
				? germanCopy(
						"The format or link of 1 cell changes",
						"Format oder Link von 1 Zelle ändert sich",
					)
				: germanCopy(
						`The format or link of ${change.cells} cells changes`,
						`Format oder Link von ${change.cells} Zellen ändert sich`,
					);
		case "setting":
			return germanCopy(...SETTING_WORDS[change.setting]);
	}
}

/** One change to a sheet, as the person deciding on it reads it. */
export const sheetChangeWords = (change: SheetChange): string =>
	change.tab ? `${change.tab} · ${changeWords(change)}` : changeWords(change);
