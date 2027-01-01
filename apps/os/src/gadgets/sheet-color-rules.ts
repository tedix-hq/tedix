import type { OsWorkbookColorRule } from "@tedix/api-contract/schemas/os-output-workbook";
import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	columnName,
	parseWorkbookRange,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { colorRuleValue } from "@tedix/api-contract/utils/workbook-color-rules";
import type { MenusContext } from "./sheet-menu-context";
import type { createSheetMenuPopover } from "./sheet-menu-popover";

const MAX_RULES = 100;

const CONDITIONS: Array<[OsWorkbookColorRule["when"], string]> = [
	["lessThan", "is less than"],
	["lessOrEqual", "is at most"],
	["greaterThan", "is more than"],
	["greaterOrEqual", "is at least"],
	["between", "is between"],
	["equal", "is"],
	["notEqual", "is not"],
	["contains", "contains"],
	["beforeToday", "is a date before today"],
	["empty", "is empty"],
	["notEmpty", "is not empty"],
	["repeated", "is repeated"],
];
const WITHOUT_VALUE = new Set(["beforeToday", "empty", "notEmpty", "repeated"]);
const ANY_VALUE = new Set(["equal", "notEqual", "contains"]);

type Look = Pick<OsWorkbookColorRule, "textColor" | "fillColor" | "bold">;
/** The first three are the colors Excel offers for its own rules. */
const LOOKS: Array<[string, Look]> = [
	["Red", { textColor: "#9c0006", fillColor: "#ffc7ce" }],
	["Yellow", { textColor: "#7f6000", fillColor: "#ffeb9c" }],
	["Green", { textColor: "#006100", fillColor: "#c6efce" }],
	["Blue", { textColor: "#1f4e79", fillColor: "#cfe2f3" }],
	["Gray", { textColor: "#595959", fillColor: "#e7e6e6" }],
	["Red text", { textColor: "#c00000" }],
	["Bold", { bold: true }],
];
const lookKey = ({ textColor, fillColor, bold }: Look) =>
	[textColor ?? "", fillColor ?? "", bold ? "b" : ""].join("|").toLowerCase();

/** `C2:C40`, or `C:C` for whole columns. */
function shownRange(text: string): string {
	const range = parseWorkbookRange(text);
	if (!range || range.rowStart > 0 || range.rowEnd < OS_SHEET_MAX_ROWS - 1)
		return text;
	const letters = (column: number) =>
		workbookRangeText({
			rowStart: 0,
			rowEnd: 0,
			columnStart: column,
			columnEnd: column,
		}).slice(0, -1);
	return `${letters(range.columnStart)}:${letters(range.columnEnd)}`;
}

function readRange(text: string): string | null {
	const columns = /^\s*\$?([a-z]{1,3})\s*:\s*\$?([a-z]{1,3})\s*$/i.exec(text);
	const range = parseWorkbookRange(
		columns ? `${columns[1]}1:${columns[2]}${OS_SHEET_MAX_ROWS}` : text,
	);
	return range &&
		range.rowEnd < OS_SHEET_MAX_ROWS &&
		range.columnEnd < OS_SHEET_MAX_COLUMNS
		? workbookRangeText(range)
		: null;
}

function describe(rule: OsWorkbookColorRule): string {
	const label = CONDITIONS.find(([when]) => when === rule.when)![1];
	const values =
		rule.when === "between"
			? ` ${rule.value} and ${rule.value2}`
			: WITHOUT_VALUE.has(rule.when)
				? ""
				: ` ${rule.value}`;
	const paired =
		rule.compareColumn === undefined
			? ""
			: ` with column ${columnName(rule.compareColumn)}`;
	return `${shownRange(rule.range)} ${label}${values}${paired}`;
}

function paint(element: HTMLElement, look: Look) {
	element.style.color = look.textColor ?? "";
	element.style.backgroundColor = look.fillColor ?? "";
	element.style.fontWeight = look.bold ? "bold" : "";
}

export function createSheetColorRules(
	ctx: Pick<
		MenusContext,
		"q" | "table" | "sheet" | "bounds" | "editable" | "workbook" | "state"
	>,
	popover: ReturnType<typeof createSheetMenuPopover>["popover"],
) {
	function element<K extends keyof HTMLElementTagNameMap>(
		tag: K,
		text = "",
	): HTMLElementTagNameMap[K] {
		const node = document.createElement(tag);
		node.textContent = text;
		if (node instanceof HTMLButtonElement) node.type = "button";
		return node;
	}

	function fill(panel: HTMLElement, close: () => void) {
		panel.classList.add("color-rules");
		const sheetId = ctx.sheet().id;
		let editing: OsWorkbookColorRule | undefined;
		const rules = () => ctx.sheet().colorRules ?? [];
		function change(
			next: (rules: OsWorkbookColorRule[]) => OsWorkbookColorRule[],
		) {
			ctx.workbook((w) => ({
				...w,
				sheets: w.sheets.map((item) => {
					if (item.id !== sheetId) return item;
					const colorRules = next(item.colorRules ?? []);
					const { colorRules: _before, ...rest } = item;
					return colorRules.length ? { ...rest, colorRules } : rest;
				}),
			}));
		}

		const list = element("ul"),
			form = element("form"),
			cells = element("input"),
			when = element("select"),
			value = element("input"),
			value2 = element("input"),
			compare = element("input"),
			look = element("select"),
			sample = element("span", "123"),
			problem = element("p"),
			save = element("button"),
			done = element("button", "Done");
		const field = (label: string, ...inputs: HTMLElement[]) => {
			const row = element("label", label);
			row.append(...inputs);
			form.append(row);
			return row;
		};
		cells.autocomplete =
			value.autocomplete =
			value2.autocomplete =
			compare.autocomplete =
				"off";
		compare.placeholder = "e.g. B";
		compare.maxLength = 3;
		value.maxLength = value2.maxLength = 200;
		for (const [key, label] of CONDITIONS) when.add(new Option(label, key));
		for (const [index, [label]] of LOOKS.entries())
			look.add(new Option(label, String(index)));
		field("Cells", cells);
		field("When the value", when);
		const first = field("Value", value),
			second = field("And", value2),
			pair = field("Match column (optional)", compare);
		field("Color", look, sample);
		sample.className = "sample";
		sample.setAttribute("aria-hidden", "true");
		problem.className = "problem";
		problem.setAttribute("role", "alert");
		save.type = "submit";
		save.className = "primary";
		const actions = element("div");
		actions.className = "filter-actions";
		actions.append(done, save);
		form.append(problem, actions);

		const chosenLook = (): Look =>
			LOOKS[Number(look.value)]?.[1] ?? {
				textColor: editing?.textColor,
				fillColor: editing?.fillColor,
				bold: editing?.bold,
			};
		function sync() {
			first.hidden = WITHOUT_VALUE.has(when.value);
			second.hidden = when.value !== "between";
			pair.hidden = when.value !== "repeated";
			paint(sample, chosenLook());
		}
		function show(rule?: OsWorkbookColorRule) {
			editing = rule;
			const { rowStart, rowEnd, columnStart, columnEnd } = ctx.bounds();
			const oneCell = rowStart === rowEnd && columnStart === columnEnd;
			cells.value = shownRange(
				rule?.range ??
					workbookRangeText({
						rowStart: oneCell ? 0 : rowStart,
						// A selected column also colors the rows that come later.
						rowEnd:
							oneCell ||
							(rowStart === 0 && rowEnd >= ctx.sheet().rows.length - 1)
								? OS_SHEET_MAX_ROWS - 1
								: rowEnd,
						columnStart,
						columnEnd,
					}),
			);
			when.value = rule?.when ?? "lessThan";
			value.value = rule ? (rule.value ?? "") : "0";
			value2.value = rule?.value2 ?? "";
			compare.value =
				rule?.compareColumn === undefined ? "" : columnName(rule.compareColumn);
			look.querySelector("[value=own]")?.remove();
			const index = rule
				? LOOKS.findIndex(([, preset]) => lookKey(preset) === lookKey(rule))
				: 0;
			if (index < 0) look.add(new Option("Colors as set", "own"));
			look.value = index < 0 ? "own" : String(index);
			save.textContent = rule ? "Save rule" : "Add rule";
			problem.textContent = "";
			sync();
		}
		function draw() {
			list.replaceChildren(
				...rules().map((rule) => {
					const item = element("li"),
						open = element("button", describe(rule)),
						remove = element("button", "✕");
					open.title = "Change this rule";
					paint(open, rule);
					open.onclick = () => {
						show(rule);
						cells.focus();
					};
					remove.className = "icon";
					remove.title = "Remove";
					remove.setAttribute("aria-label", `Remove rule: ${describe(rule)}`);
					remove.onclick = () => {
						change((all) => all.filter(({ id }) => id !== rule.id));
						draw();
						show();
						cells.focus();
					};
					item.append(open, remove);
					return item;
				}),
			);
			list.hidden = !rules().length;
		}
		when.onchange = look.onchange = sync;
		done.onclick = () => {
			close();
			ctx.table.focus({ preventScroll: true });
		};
		form.onsubmit = (event) => {
			event.preventDefault();
			if (!ctx.editable()) return;
			const range = readRange(cells.value),
				condition = when.value as OsWorkbookColorRule["when"],
				from = value.value.trim(),
				to = value2.value.trim();
			const fail = (text: string, input: HTMLElement) => {
				problem.textContent = text;
				input.focus();
			};
			if (!range)
				return fail("Enter cells such as C2:C40, or C:C for a column.", cells);
			let compareColumn: number | undefined;
			if (condition === "repeated") {
				const { columnStart, columnEnd } = parseWorkbookRange(range)!;
				if (columnStart !== columnEnd)
					return fail("Choose cells in one column.", cells);
				const letters = compare.value.trim();
				if (letters) {
					const column = parseWorkbookRange(`${letters}1`);
					if (
						!/^[a-z]+$/i.test(letters) ||
						!column ||
						column.columnStart === columnStart
					)
						return fail("Enter a different column letter, such as B.", compare);
					compareColumn = column.columnStart;
				}
			}
			if (!WITHOUT_VALUE.has(condition)) {
				if (!from) return fail("Enter a value.", value);
				const wrong = (text: string) =>
					!ANY_VALUE.has(condition) && typeof colorRuleValue(text) !== "number";
				const format =
					"Enter a number such as 0.5, or a date such as 2026-12-31.";
				if (wrong(from)) return fail(format, value);
				if (condition === "between" && (!to || wrong(to)))
					return fail(format, value2);
			}
			if (!editing && rules().length >= MAX_RULES)
				return fail(`A sheet can have up to ${MAX_RULES} rules.`, cells);
			const { textColor, fillColor, bold } = chosenLook();
			const rule: OsWorkbookColorRule = {
				id: editing?.id ?? "rule-" + crypto.randomUUID(),
				range,
				when: condition,
				...(WITHOUT_VALUE.has(condition) ? {} : { value: from }),
				...(condition === "between" ? { value2: to } : {}),
				...(compareColumn === undefined ? {} : { compareColumn }),
				...(textColor ? { textColor } : {}),
				...(fillColor ? { fillColor } : {}),
				...(bold ? { bold } : {}),
			};
			const text = JSON.stringify({ ...rule, id: "" });
			if (
				rules().some(
					(item) =>
						item.id !== rule.id && JSON.stringify({ ...item, id: "" }) === text,
				)
			)
				return fail("This rule is already in the list.", cells);
			// Someone else may have removed the rule while it was open here.
			change((all) =>
				all.some(({ id }) => id === rule.id)
					? all.map((item) => (item.id === rule.id ? rule : item))
					: [...all, rule],
			);
			draw();
			show();
			save.focus();
		};
		panel.append(element("h2", "Color cells by value"), list, form);
		draw();
		show();
		queueMicrotask(() => value.focus());
	}

	return () => {
		if (!ctx.state.draft || !ctx.editable()) return;
		popover(ctx.q("#more"), "Color cells by value", "dialog", fill, {
			form: true,
		});
	};
}
