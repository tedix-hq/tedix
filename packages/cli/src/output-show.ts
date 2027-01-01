import { OsOutputRevisionSchema } from "@tedix/api-contract/schemas/os-output-content";
import { renderOsDocumentMarkdown } from "@tedix/api-contract/utils/os-output-markdown";
import {
	sheetCsvRows,
	sheetCsvText,
} from "@tedix/api-contract/utils/sheet-csv";
import * as z from "zod";
import { parseServerResponse } from "./server-response";
import { type CliOptions, looksLikeUuid } from "./shared";

export const OUTPUT_SHOW_USAGE =
	"tedix output show <id> [--format md|csv|json] [--revision <n>] [--sheet <name|n>]";

interface OutputShowRequest {
	outputId: string;
	format?: "md" | "csv" | "json";
	revision?: number;
	sheet?: string;
}

export function parseOutputShow(options: CliOptions): OutputShowRequest {
	const [verb, outputId, ...rest] = options.positionals ?? [];
	if (verb !== "show" || !outputId || rest.length)
		throw new Error(`Usage: ${OUTPUT_SHOW_USAGE}`);
	if (!looksLikeUuid(outputId)) throw new Error("Output ID must be a UUID");
	const format = options.outputFormat ?? (options.json ? "json" : undefined);
	if (
		format !== undefined &&
		format !== "md" &&
		format !== "csv" &&
		format !== "json"
	)
		throw new Error("--format must be md, csv, or json");
	if (options.json && format !== "json")
		throw new Error("--json requires --format json when a format is specified");
	if (options.outputSheet !== undefined && format === "json")
		throw new Error("--sheet cannot be used with --format json");
	return {
		outputId: outputId.toLowerCase(),
		format,
		revision: options.outputRevision,
		sheet: options.outputSheet,
	};
}

const CurrentOutputSchema = z.object({
	// The gateway defaults to a compact current read. Older gateways return
	// these fields; keep them in JSON only when the server actually sends them.
	currentRevision: OsOutputRevisionSchema.partial({
		organizationId: true,
		accessEnvelope: true,
		createdByKind: true,
		createdById: true,
	}),
});
const OutputHistorySchema = z.object({
	revisions: z.array(OsOutputRevisionSchema),
});

export async function showOutput(
	call: (callable: string, input: Record<string, unknown>) => Promise<unknown>,
	{ outputId, format, revision, sheet }: OutputShowRequest,
	warn: (message: string) => void = () => {},
): Promise<string> {
	const saved =
		revision === undefined
			? parseServerResponse(
					CurrentOutputSchema,
					await call("os.get_os_output", { outputId }),
					"The current Output",
				).currentRevision
			: parseServerResponse(
					OutputHistorySchema,
					await call("os.get_os_output_history", { outputId, revision }),
					"The Output history",
				).revisions[0];
	if (!saved) throw new Error(`Output ${outputId} has no revision ${revision}`);
	if (
		saved.outputId !== outputId ||
		(revision !== undefined && saved.revision !== revision)
	)
		throw new Error("The gateway returned a different Output revision");
	const { content } = saved;
	if (sheet !== undefined && content.kind !== "sheet")
		throw new Error("--sheet applies only to sheet Outputs");
	const selectedFormat =
		format ??
		(content.kind === "document"
			? "md"
			: content.kind === "sheet"
				? "csv"
				: "json");
	if (selectedFormat === "json") return JSON.stringify(saved, null, 2) + "\n";
	if (selectedFormat === "md" && content.kind === "document")
		return renderOsDocumentMarkdown(content);
	if (selectedFormat === "csv" && content.kind === "sheet") {
		const { sheets } = content.workbook;
		const picked =
			sheet === undefined
				? sheets[0]
				: (sheets.find((candidate) => candidate.name === sheet) ??
					(/^\d+$/.test(sheet) ? sheets[Number(sheet) - 1] : undefined));
		if (!picked)
			throw new Error(
				`No sheet "${sheet}". Sheets: ${sheets.map((s, i) => `${i + 1} ${s.name}`).join(", ")}`,
			);
		if (sheet === undefined && sheets.length > 1)
			warn(
				`Showing sheet 1 of ${sheets.length} (${picked.name}); use --sheet <name|n> for another or --format json for all sheets\n`,
			);
		return sheetCsvText(sheetCsvRows(picked));
	}
	throw new Error(
		`--format ${selectedFormat} is unavailable for ${content.kind} Outputs. Use --format json.`,
	);
}
