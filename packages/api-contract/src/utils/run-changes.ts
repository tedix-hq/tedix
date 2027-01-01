/**
 * What is new, changed or gone between two results of a scheduled task. Tables
 * compare by row, named by their first column; other text compares by heading.
 * Anything else says it cannot be compared: it never reads as "no change".
 */

export interface RunChangeItem {
	kind: "new" | "changed" | "removed";
	name: string;
	/** Table columns, or one unnamed entry holding a section's earlier text. */
	values: { label: string; before?: string; after?: string }[];
}

export type RunComparison =
	| { status: "unchanged"; by: "row" | "section" }
	| {
			status: "changed";
			by: "row" | "section";
			items: RunChangeItem[];
			/** Changes left out of `items`. */
			more?: number;
	  }
	| {
			status: "not_comparable";
			reason: "no_structure" | "layout" | "repeated_names";
	  };

/** A comparison as saved with the run that finished. */
export type RunChanges = (RunComparison | { status: "first" }) & {
	/** When the successful run compared with started. */
	since?: string;
	/** Nothing changed and the person asked to hear only about changes. */
	quiet?: true;
};

const MAX_ITEMS = 50;
const MAX_TEXT = 500;

const plain = (text: string) =>
	text
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\*\*|__|~~|`/g, "")
		.replace(/\s+/g, " ")
		.trim();
const clip = (text: string) =>
	text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;

/** Lines with fenced code marked, so its pipes and hashes are only text. */
function lines(text: string) {
	let fence: string | null = null;
	return text.split(/\r?\n/).map((line) => {
		const mark = /^\s*(```|~~~)/.exec(line)?.[1];
		const code = fence !== null || mark !== undefined;
		if (mark) fence = fence === null ? mark : fence === mark ? null : fence;
		return { line, code };
	});
}

const cells = (line: string) =>
	line
		.trim()
		.replace(/^\||(?<!\\)\|$/g, "")
		.split(/(?<!\\)\|/)
		.map((cell) => plain(cell.replaceAll("\\|", "|")));

interface Table {
	columns: string[];
	rows: string[][];
}

function tables(text: string): Table[] {
	const all = lines(text);
	const found: Table[] = [];
	for (let index = 0; index + 1 < all.length; index++) {
		const head = all[index]!;
		const rule = all[index + 1]!;
		if (head.code || !head.line.includes("|")) continue;
		if (!/^\s*\|?(\s*:?-+:?\s*\|)+(\s*:?-+:?\s*)?$/.test(rule.line)) continue;
		const table: Table = { columns: cells(head.line), rows: [] };
		for (index += 2; index < all.length; index++) {
			const row = all[index]!;
			if (row.code || !row.line.includes("|")) break;
			table.rows.push(cells(row.line));
		}
		index--;
		found.push(table);
	}
	return found;
}

/** Each row as its values by column, named by the first column. */
function rows(found: Table[]) {
	const named = new Map<string, Map<string, string>>();
	for (const { columns, rows } of found) {
		for (const row of rows) {
			const name = row[0] ?? "";
			if (!name || named.has(name)) return null;
			named.set(
				name,
				new Map(
					columns.slice(1).map((label, at) => [label, row[at + 1] ?? ""]),
				),
			);
		}
	}
	return named;
}

const layout = (found: Table[]) =>
	found
		.map(({ columns: [first, ...rest] }) =>
			[first, ...rest.sort()].join("\n").toLowerCase(),
		)
		.join("\n\n");

/** Text under each heading; text before the first one has an empty name. */
function sections(text: string) {
	const named = new Map<string, string[]>();
	let body: string[] = [];
	let headings = 0;
	named.set("", body);
	for (const { line, code } of lines(text)) {
		const heading = code ? undefined : /^ {0,3}#{1,6}\s+(.*)$/.exec(line)?.[1];
		if (heading === undefined) {
			body.push(line);
			continue;
		}
		const name = plain(heading.replace(/\s+#+\s*$/, ""));
		if (named.has(name)) return null;
		headings++;
		named.set(name, (body = []));
	}
	const joined = new Map(
		[...named].map(([name, body]) => [name, body.join("\n").trim()]),
	);
	if (!joined.get("")) joined.delete("");
	return { headings, joined };
}

function result(by: "row" | "section", items: RunChangeItem[]): RunComparison {
	if (!items.length) return { status: "unchanged", by };
	const more = items.length - MAX_ITEMS;
	return {
		status: "changed",
		by,
		items: items.slice(0, MAX_ITEMS),
		...(more > 0 ? { more } : {}),
	};
}

export function compareRuns(previous: string, current: string): RunComparison {
	const oldTables = tables(previous);
	const newTables = tables(current);
	const items: RunChangeItem[] = [];
	if (oldTables.length || newTables.length) {
		if (layout(oldTables) !== layout(newTables))
			return { status: "not_comparable", reason: "layout" };
		const before = rows(oldTables);
		const after = rows(newTables);
		if (!before || !after)
			return { status: "not_comparable", reason: "repeated_names" };
		for (const [name, values] of after) {
			const earlier = before.get(name);
			const changed = [...values]
				.filter(([label, value]) => earlier?.get(label) !== value)
				.map(([label, value]) => ({
					label,
					...(earlier ? { before: clip(earlier.get(label) ?? "") } : {}),
					after: clip(value),
				}));
			if (!earlier) items.push({ kind: "new", name, values: changed });
			else if (changed.length)
				items.push({ kind: "changed", name, values: changed });
		}
		for (const [name, values] of before)
			if (!after.has(name))
				items.push({
					kind: "removed",
					name,
					values: [...values].map(([label, value]) => ({
						label,
						before: clip(value),
					})),
				});
		return result("row", items);
	}
	const before = sections(previous);
	const after = sections(current);
	if (!before || !after)
		return { status: "not_comparable", reason: "repeated_names" };
	if (!before.headings || !after.headings)
		return { status: "not_comparable", reason: "no_structure" };
	for (const [name, text] of after.joined) {
		const earlier = before.joined.get(name);
		if (earlier === undefined) items.push({ kind: "new", name, values: [] });
		else if (plain(earlier) !== plain(text))
			items.push({
				kind: "changed",
				name,
				values: [{ label: "", before: clip(earlier) }],
			});
	}
	for (const [name, text] of before.joined)
		if (!after.joined.has(name))
			items.push({
				kind: "removed",
				name,
				values: [{ label: "", before: clip(text) }],
			});
	return result("section", items);
}
