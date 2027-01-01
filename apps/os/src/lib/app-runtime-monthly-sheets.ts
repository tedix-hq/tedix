import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { parseWorkbookRange } from "@tedix/api-contract/utils/os-workbook-pivot";
import {
	activeWorkbookSheet,
	projectWorkbook,
} from "@tedix/api-contract/utils/workbook-literals";
import { z } from "zod";
import { osApi } from "./api";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { listWorkspaceSheets } from "./app-runtime-report-figures";
import { monthlySheetMonths } from "./monthly-sheet-months";
import { isWorkspaceAccessDenied } from "./workspace-verification";

const maxFiles = 24;
// Bound the combined table before materializing a new workbook or patch.
const maxCells = 100_000;
const requestSchema = z.object({
	sources: z
		.array(z.object({ id: z.uuid(), month: z.number().int().min(1).max(12) }))
		.min(2)
		.max(maxFiles),
	range: z.string().max(40),
	hasHeaders: z.boolean(),
	destination: z.uuid().nullable(),
	title: z.string().trim().min(1).max(120),
});

export type MonthlyRequest = z.infer<typeof requestSchema>;
export type MonthlyFiles = Awaited<ReturnType<typeof listWorkspaceSheets>>;

export interface MonthlyPreview {
	files: Array<{
		title: string;
		tab?: string;
		month: number;
		count: number;
		problems: string[];
	}>;
	missing: number[];
	columns: string[];
	count: number;
	canSave: boolean;
	revisions: Array<string | null>;
}

export interface MonthlySave {
	id: string;
	tab: string;
	url: string;
}

const saveSchema = z.object({
	request: requestSchema,
	revisions: z.array(z.uuid().nullable()).max(maxFiles),
	saveId: z.uuid(),
});

async function readSheet(workspaceId: string, outputId: string) {
	const read = await osApi.osWorkspaces.outputs.get({ workspaceId, outputId });
	if (
		read.output.workspaceId !== workspaceId ||
		read.output.status !== "active" ||
		read.currentRevision.content.kind !== "sheet"
	)
		return null;
	return { ...read, content: read.currentRevision.content };
}

function monthlyRows(
	sheet: OsWorkbookSheet,
	request: MonthlyRequest,
	range: NonNullable<ReturnType<typeof parseWorkbookRange>>,
) {
	const { columnStart, columnEnd, rowStart, rowEnd } = range;
	const columns = sheet.columns
		.slice(columnStart, columnEnd + 1)
		.map(({ label }, index) =>
			request.hasHeaders
				? String(
						sheet.rows[rowStart]?.[columnStart + index]?.value ?? "",
					).trim()
				: label,
		);
	const rows = sheet.rows
		.slice(rowStart + Number(request.hasHeaders), rowEnd + 1)
		.map((row) =>
			columns.map((_, index) => row[columnStart + index]?.value ?? null),
		)
		.filter((row) => row.some((value) => value !== null && value !== ""));
	return { columns, rows };
}

async function plan(
	workspaceId: string,
	request: MonthlyRequest,
	range: NonNullable<ReturnType<typeof parseWorkbookRange>>,
) {
	const months = request.sources.map(({ month }) => month);
	const files = await Promise.all(
		request.sources.map(async ({ id, month }) => {
			const problems: string[] = [];
			if (months.indexOf(month) !== months.lastIndexOf(month))
				problems.push("Duplicate month");
			const read = await readSheet(workspaceId, id).catch((error: unknown) => {
				if (isWorkspaceAccessDenied(error)) return null;
				throw error;
			});
			if (!read) {
				problems.push("Sheet is unavailable");
				return {
					month,
					title: "Unavailable file",
					problems,
					revision: null,
					rows: [],
					columns: [],
				};
			}
			const title = read.output.title;
			const sheet = activeWorkbookSheet(read.content.workbook);
			const file = {
				title,
				tab: sheet.name,
				month,
				problems,
				revision: read.currentRevision.id,
			};
			if (read.currentRevision.accessEnvelope?.sources.length !== 0) {
				problems.push(
					"The source has access restrictions that cannot carry over to this table",
				);
				return { ...file, rows: [], columns: [] };
			}
			const data = monthlyRows(sheet, request, range);
			if (
				range.columnEnd >= sheet.columns.length ||
				data.columns.some((label) => !label)
			)
				problems.push(
					"Column mismatch: a selected column or its header is missing",
				);
			if (data.columns.some((label) => label.length > 200))
				problems.push("A column header is longer than 200 characters");
			if (!data.rows.length) problems.push("No data rows in this range");
			return { ...file, ...data };
		}),
	);

	const ordered = files.toSorted(
		(a, b) => a.month - b.month || a.title.localeCompare(b.title),
	);
	const reference = ordered.find(
		({ columns }) =>
			columns.length === range.columnEnd - range.columnStart + 1 &&
			columns.every(Boolean),
	);
	for (const file of files) {
		if (
			reference &&
			file !== reference &&
			file.columns.length === reference.columns.length &&
			file.columns.every(Boolean) &&
			file.columns.some((column, index) => column !== reference.columns[index])
		)
			file.problems.push(`Column mismatch with ${reference.title}`);
	}
	const preview: MonthlyPreview = {
		files: ordered.map(
			({ rows, columns: _columns, revision: _revision, ...file }) => ({
				...file,
				count: rows.length,
			}),
		),
		missing: Array.from({ length: 12 }, (_, index) => index + 1).filter(
			(month) => !months.includes(month),
		),
		columns: reference?.columns ?? [],
		count: files.reduce((total, file) => total + file.rows.length, 0),
		canSave: files.every(({ problems }) => !problems.length),
		revisions: files.map(({ revision }) => revision),
	};
	return { preview, files: ordered };
}

export async function callMonthlySheets(
	workspaceId: string,
	method: string,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	if (method === "sheet.monthly.list")
		return { ok: true, value: await listWorkspaceSheets(workspaceId) };
	const saving = method === "sheet.monthly.save";
	if (!saving && method !== "sheet.monthly.preview")
		return { ok: false, error: "unknown_method" };
	const save = saving ? saveSchema.safeParse(args) : undefined;
	const parsed = save?.success
		? { success: true as const, data: save.data.request }
		: requestSchema.safeParse(args);
	if (!parsed.success || (saving && !save?.success))
		return { ok: false, error: "bad_arguments" };
	const request = parsed.data;
	const range = parseWorkbookRange(request.range);
	if (!range || range.columnEnd - range.columnStart >= 701)
		return {
			ok: false,
			error: "bad_arguments",
			detail:
				"Enter a cell range such as A1:D2, leaving room for the Month column.",
		};
	const height = range.rowEnd - range.rowStart + 1 - Number(request.hasHeaders);
	const width = range.columnEnd - range.columnStart + 2;
	if (height * width * request.sources.length > maxCells)
		return {
			ok: false,
			error: "too_large",
			detail:
				"Choose a smaller range. The preview can check up to 100,000 cells across the selected files.",
		};
	const sourceIds = new Set(request.sources.map(({ id }) => id));
	if (
		sourceIds.size !== request.sources.length ||
		(request.destination && sourceIds.has(request.destination))
	)
		return {
			ok: false,
			error: "bad_arguments",
			detail:
				"Choose a separate destination so the source files stay unchanged.",
		};

	const { files, preview } = await plan(workspaceId, request, range);
	if (!save?.success) return { ok: true, value: preview };

	const { revisions, saveId } = save.data;
	if (
		!preview.canSave ||
		revisions.length !== preview.revisions.length ||
		preview.revisions.some((revision, index) => revision !== revisions[index])
	)
		return {
			ok: false,
			error: "revision_conflict",
			detail:
				"Source files changed or are unavailable. Preview the range again before saving.",
		};

	// The request schema restricts month to 1–12.
	const rows = files.flatMap(({ month, rows }) =>
		rows.map((row) => [monthlySheetMonths[month - 1]!, ...row]),
	);
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: ["Month", ...preview.columns],
		rows,
	});
	const tab = activeWorkbookSheet(workbook);
	tab.id = saveId;
	tab.name = request.title;
	// Values copied from formulas may be strings beginning with "=". Keep them literal.
	for (const row of tab.rows)
		for (const cell of row)
			if (cell?.input.startsWith("=")) cell.format = { numberFormat: "text" };
	workbook.activeSheetId = tab.id;
	const note = "Gathered values from monthly sheets";
	let id: string;
	if (request.destination) {
		const target = await readSheet(workspaceId, request.destination);
		if (!target) return { ok: false, error: "not_permitted" };
		const tabs = target.content.workbook.sheets;
		// A retry after a lost response must not add a second copy of the tab.
		if (!tabs.some(({ id }) => id === tab.id)) {
			if (
				tabs.length >= 32 ||
				tabs.some(({ name }) => name.toLowerCase() === tab.name.toLowerCase())
			)
				return {
					ok: false,
					error: "bad_arguments",
					detail:
						"Choose an unused tab name in a workbook with room for a new tab.",
				};
			await osApi.osWorkspaces.outputs.patch({
				outputId: target.output.id,
				baseRevision: target.currentRevision.revision,
				note,
				patch: {
					kind: "sheet",
					ops: [
						{
							op: "arrange",
							path: ["workbook", "sheets"],
							order: [...tabs.map(({ id }) => id), tab.id],
							insert: [tab],
						},
					],
				},
			});
		}
		id = target.output.id;
	} else {
		const { output } = await osApi.osWorkspaces.outputs.create({
			workspaceId,
			kind: "sheet",
			title: request.title,
			idempotencyKey: saveId,
			content: projectWorkbook(workbook),
			note,
		});
		id = output.id;
	}
	return {
		ok: true,
		value: {
			id,
			tab: tab.name,
			url: new URL(
				`/workspace/${workspaceId}?workpiece=output%3A${id}&pane=workpiece`,
				window.location.origin,
			).href,
		} satisfies MonthlySave,
	};
}
