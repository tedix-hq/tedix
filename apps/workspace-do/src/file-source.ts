import {
	SheetCellSourceSchema,
	type SheetSourceLocator,
} from "@tedix/api-contract/schemas/os-sheet-source";
import {
	SHEET_SOURCE_PREVIEW_COLUMNS,
	SHEET_SOURCE_PREVIEW_ROWS,
	workbookSourceRange,
} from "@tedix/api-contract/utils/sheet-source";
import {
	isFileTextLimitNote,
	type WorkspaceFileText,
} from "@tedix/api-contract/utils/workspace-file-text";
import { CallNotApplied, parseInput } from "./call-failure";
import { FILE_TEXT_PART_CHARS, encodedLength } from "./file-text";

type SourceInput = {
	outputId: string;
	revision: number;
	locator: SheetSourceLocator;
	chatOnly?: boolean;
};

type SourceFile = {
	named: { title: string };
	revision?: number;
	chatFile?: {
		workspaceId: string;
		chat: { conversationId: string; seq: number };
	} | null;
	format?: WorkspaceFileText["format"];
	lines?: string[];
	reason?: string;
};

const PDF_PAGE = /^## Page (\d+)$/;
const NO_PAGE_TEXT = "(This page has no readable text.)";
const DAMAGED_PAGE_TEXT = "(Some characters in this text could not be read.)";

function passage(
	lines: string[],
	format: SourceFile["format"],
	locator: SheetSourceLocator,
): { text: string; partial?: true } | undefined {
	switch (locator.kind) {
		case "text": {
			if (format !== "text" && format !== "docx" && format !== "pptx") return;
			if (locator.lastLine > lines.length) return;
			const selected = lines.slice(locator.firstLine - 1, locator.lastLine);
			if (selected.some(isFileTextLimitNote)) return;
			return { text: selected.join("\n") };
		}
		case "pdf": {
			if (format !== "pdf") return;
			const start = lines.indexOf(`## Page ${locator.page}`);
			if (start < 0) return;
			const next = lines.findIndex(
				(line, index) => index > start && PDF_PAGE.test(line),
			);
			const selected = lines.slice(start + 1, next === -1 ? undefined : next);
			if (selected.includes(NO_PAGE_TEXT)) return;
			const partial =
				selected.some(isFileTextLimitNote) ||
				selected.includes(DAMAGED_PAGE_TEXT);
			const text = selected
				.filter((line) => !isFileTextLimitNote(line))
				.join("\n")
				.trim();
			return text ? { text, ...(partial ? { partial: true } : {}) } : undefined;
		}
		case "workbook": {
			if (format !== "xlsx" && format !== "csv") return;
			const { start, end } = workbookSourceRange(locator.range)!;
			if (
				end.row - start.row >= SHEET_SOURCE_PREVIEW_ROWS ||
				end.column - start.column >= SHEET_SOURCE_PREVIEW_COLUMNS
			)
				return;
			const heading =
				format === "csv" ? -1 : lines.indexOf(`## ${locator.sheet}`);
			if (format === "csv" ? locator.sheet !== "Sheet1" : heading < 0) return;
			const header = heading + (format === "csv" ? 1 : 2);
			const columns = lines[header]?.slice(2, -2).split(" | ");
			if (columns?.[0] !== "Row" || columns.length - 1 < end.column) return;
			if (header + end.row >= lines.length) return;
			const selected = [
				`| Row | ${columns.slice(start.column, end.column + 1).join(" | ")} |`,
			];
			let remaining = FILE_TEXT_PART_CHARS - encodedLength(selected[0]!);
			for (let row = start.row; row <= end.row; row++) {
				const line = lines[header + row]!;
				// Cells are escaped by tableLine. A missing trailing cell is blank.
				const cells = line.slice(2, -2).split(" | ");
				if (cells[0] !== String(row)) return;
				const values = [];
				for (let col = start.column; col <= end.column; col++)
					values.push(cells[col] ?? "");
				const result = `| ${row} | ${values.join(" | ")} |`;
				remaining -= encodedLength(result) + 2;
				if (remaining < 0) return;
				selected.push(result);
			}
			return { text: selected.join("\n") };
		}
	}
}

export function readFileSource(input: SourceInput, file: SourceFile) {
	const { outputId, revision, locator } = parseInput(
		SheetCellSourceSchema,
		input,
	);
	const named = { outputId, title: file.named.title, revision, locator };
	if (file.revision !== revision)
		throw new CallNotApplied(
			"The file version changed. Open it again before citing it.",
		);
	if (!file.lines)
		return { ...named, readable: false as const, reason: file.reason };
	const selected = passage(file.lines, file.format, locator);
	if (!selected)
		return {
			...named,
			readable: false as const,
			reason:
				"This passage is invalid or its text is unavailable in the saved file.",
		};
	const { text } = selected;
	if (
		text.length > FILE_TEXT_PART_CHARS ||
		encodedLength(text) > FILE_TEXT_PART_CHARS
	)
		return {
			...named,
			readable: false as const,
			reason:
				"This passage is too large to check here. Read a smaller selection where possible.",
		};
	const search = new URLSearchParams({
		sourceVersion: String(revision),
		sourceLocation: JSON.stringify(locator),
	});
	let href = `/outputs/${outputId}?${search}`;
	if (file.chatFile) {
		const { workspaceId, chat } = file.chatFile;
		search.set("pane", "chat");
		search.set("conversation", chat.conversationId);
		search.set("chatFile", `${outputId}:${chat.seq}`);
		href = `/workspace/${workspaceId}?${search}`;
	}
	return {
		...named,
		readable: true as const,
		...selected,
		href,
	};
}
