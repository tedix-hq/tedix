import type {
	OsOutputContent,
	SheetContent,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";

const fields = ["contract", "notice", "recipient", "muted"] as const;
const termFields = ["start", "term", "noticeDays"] as const;
type Column = (typeof fields)[number];
type TermField = (typeof termFields)[number];
type Terms = Record<TermField, string>;
type RegisterSettings = {
	sheetName: string;
	columns: Record<Column | TermField, string> & { source?: string };
};

function documentId(value: unknown) {
	const text = String(value ?? "").trim();
	const id = text.match(
		/^(?:(?:https?:\/\/[^/]+)?\/outputs\/)?([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:[?#].*)?$/i,
	)?.[1];
	return id?.toLowerCase() ?? null;
}

function dateOnly(value: string) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000"))
		return null;
	const date = new Date(`${value}T00:00:00Z`);
	return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value
		? date
		: null;
}

function formatDate(date: Date) {
	if (!Number.isFinite(+date)) return null;
	const value = date.toISOString().split("T")[0]!;
	return dateOnly(value) ? value : null;
}

function addMonths(date: Date, months: number) {
	const day = date.getUTCDate();
	const month = date.getUTCMonth() + months;
	date.setUTCMonth(month + 1, 0);
	date.setUTCDate(Math.min(day, date.getUTCDate()));
}

export function reminderDate(notice: string) {
	const date = dateOnly(notice);
	if (!date) return null;
	addMonths(date, -2);
	return formatDate(date);
}

export function calculateNotice({ start, term, noticeDays }: Terms) {
	const end = dateOnly(start);
	const months = Number(term);
	const days = Number(noticeDays);
	if (
		!end ||
		!/^\d+$/.test(term) ||
		!Number.isSafeInteger(months) ||
		months < 1 ||
		!/^\d+$/.test(noticeDays) ||
		!Number.isSafeInteger(days)
	)
		return null;
	addMonths(end, months);
	if (!formatDate(end)) return null;
	end.setUTCDate(end.getUTCDate() - days);
	const notice = formatDate(end);
	return notice && notice >= start ? notice : null;
}

export function noticeWindowEnd(today: string) {
	const end = dateOnly(today)!;
	end.setUTCDate(end.getUTCDate() + 60);
	return formatDate(end)!;
}

export function registerRows(
	content: OsOutputContent,
	{ sheetName, columns }: RegisterSettings,
) {
	const sheet =
		content?.kind === "sheet"
			? content.workbook?.sheets.find(({ name }) => name === sheetName)
			: undefined;
	if (!sheet) return null;
	const labels = sheet.columns.map(({ label }) => label);
	const allFields = [...fields, ...termFields];
	if (
		new Set(allFields.map((field) => columns[field])).size !== allFields.length
	)
		return null;
	const indexes = <Key extends Column | TermField | "source">(
		keys: readonly Key[],
		headings: unknown[],
	) =>
		Object.fromEntries(
			keys.map((key) => {
				const label = columns[key];
				const index = headings.indexOf(label);
				return [
					key,
					label && index === headings.lastIndexOf(label) ? index : -2,
				];
			}),
		) as Record<Key, number>;
	let headings: unknown[] = labels;
	let index = indexes(fields, headings);
	let firstRow = 0;
	if (Object.values(index).some((column) => column < 0)) {
		headings = sheet.rows[0]?.map((cell) => cell?.value) ?? [];
		index = indexes(fields, headings);
		firstRow = 1;
	}
	if (Object.values(index).some((column) => column < 0)) return null;
	const termIndex = indexes(termFields, headings);
	if (Object.values(termIndex).includes(-2)) return null;
	const sourceColumn = allFields.some(
		(field) => columns[field] === columns.source,
	)
		? -1
		: indexes(["source"], headings).source;
	return {
		sheet,
		firstRow,
		termIndex,
		recipientColumn: index.recipient,
		rows: sheet.rows.slice(firstRow).flatMap((row, offset) => {
			const text = (column: number) => String(row[column]?.value ?? "").trim();
			const contract = text(index.contract);
			if (!contract) return [];
			const explicit = text(index.notice);
			const terms = {
				start: text(termIndex.start),
				term: text(termIndex.term),
				noticeDays: text(termIndex.noticeDays),
			};
			const notice = explicit || calculateNotice(terms) || "";
			const muted = text(index.muted).toLowerCase();
			return [
				{
					rowIndex: firstRow + offset,
					contract,
					explicit,
					terms,
					notice,
					sourceDocumentId: documentId(row[sourceColumn]?.value),
					reminder: reminderDate(notice),
					recipient: text(index.recipient),
					muteState:
						muted === "yes" || muted === "true"
							? "muted"
							: muted === "no" || muted === "false"
								? "ready"
								: "invalidMute",
				},
			];
		}),
	};
}

export const noticeTaskPrefix = "contract-notice:";

export function upcomingReviewDueDate(
	notice: string,
	reminder: string | null,
	today: string,
	windowEnd: string,
) {
	if (!reminder || notice <= today || notice > windowEnd) return null;
	return reminder < today ? today : reminder;
}

export function reassign(
	content: SheetContent,
	{
		sheet,
		recipientColumn,
	}: { sheet: OsWorkbookSheet; recipientColumn: number },
	rowIndex: number,
	recipient: string,
) {
	return updateSheet(content, sheet, [rowIndex], (target) => {
		setCell(target, rowIndex, recipientColumn, recipient);
	});
}

export function renew(
	content: SheetContent,
	{ sheet, firstRow, termIndex }: NonNullable<ReturnType<typeof registerRows>>,
	columns: RegisterSettings["columns"],
	rowIndex: number,
	terms: Terms,
) {
	if (!calculateNotice(terms)) throw new Error("Invalid contract terms");
	const changedRows =
		firstRow && Object.values(termIndex).includes(-1)
			? [0, rowIndex]
			: [rowIndex];
	return updateSheet(content, sheet, changedRows, (target) => {
		for (const field of termFields) {
			let column = termIndex[field];
			if (column === -1) {
				column = target.columns.length;
				target.columns.push({
					id: crypto.randomUUID(),
					label: columns[field],
					width: 120,
				});
				if (firstRow) setCell(target, 0, column, columns[field]);
			}
			setCell(
				target,
				rowIndex,
				column,
				field === "start" ? terms.start : Number(terms[field]),
			);
		}
	});
}

function setCell(
	sheet: OsWorkbookSheet,
	rowIndex: number,
	column: number,
	value: string | number,
) {
	const row = sheet.rows[rowIndex]!;
	const { format } = row[column] ?? {};
	while (row.length < column) row.push({ input: "", value: null });
	row[column] = {
		input: String(value),
		value,
		...(format && { format }),
	};
}

function updateSheet(
	content: SheetContent,
	sheet: OsWorkbookSheet,
	changedRows: number[],
	update: (target: OsWorkbookSheet) => void,
) {
	const next = structuredClone(content);
	const target = next.workbook.sheets.find(({ id }) => id === sheet.id)!;
	update(target);
	if (next.workbook.activeSheetId === sheet.id) {
		next.columns = target.columns.map(({ label }) => label);
		for (const rowIndex of changedRows) {
			const row = target.rows[rowIndex]!;
			next.rows[rowIndex] = row.map((cell) => cell?.value ?? null);
		}
	}
	return next;
}
