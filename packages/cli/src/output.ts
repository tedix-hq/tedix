import { stripVTControlCharacters } from "node:util";
import {
	OsOutputRevisionSchema,
	OsOutputSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { z } from "zod";
import {
	callGatewayTool,
	type GatewayProjectionClient,
} from "./gateway-projection";
import { looksLikeUuid, type CliOptions } from "./shared";
import { OUTPUT_SHOW_USAGE } from "./output-show";

const LIST_USAGE =
	"tedix output list --workspace <id> [--kind document|sheet|presentation] [--json]";
const LIBRARY_LIMIT = 100; // Same limit as the workspace library in Tedix OS.

interface OutputListRequest {
	workspaceId: string;
	kind?: "document" | "sheet" | "presentation";
	json: boolean;
}

const LibraryPageSchema = z.object({
	items: z.array(
		z.object({
			output: OsOutputSchema.pick({
				id: true,
				title: true,
				kind: true,
				updatedAt: true,
			}),
			currentRevision: OsOutputRevisionSchema.pick({ revision: true }),
		}),
	),
	truncated: z.boolean(),
});

export function outputUsage(): string {
	return [
		"tedix output — read the Tedix OS workspace library",
		"",
		`  ${LIST_USAGE}`,
		"        Show each Output's ID, title, kind, current revision, and last change.",
		"        Use -w <profile> before the command to select a login profile.",
		"",
		`  ${OUTPUT_SHOW_USAGE}`,
		"        Print the latest saved revision unless --revision selects another.",
		"        Documents default to Markdown and sheets to CSV of their first tab.",
		"        --sheet <name|n> picks another tab; a stderr note says when tabs are left out.",
		"        Use JSON for the full structured revision, including all sheet tabs.",
	].join("\n");
}

export function parseOutputListRequest(
	options: Pick<
		CliOptions,
		"positionals" | "outputWorkspaceId" | "outputKind" | "json"
	>,
): OutputListRequest {
	const {
		positionals,
		outputWorkspaceId: workspaceId,
		outputKind: kind,
		json,
	} = options;
	if (positionals?.[0] !== "list" || positionals.length !== 1) {
		throw new Error(`Usage: ${LIST_USAGE}`);
	}
	if (!workspaceId || !looksLikeUuid(workspaceId)) {
		throw new Error("--workspace must be a Tedix OS workspace UUID");
	}
	if (
		kind !== undefined &&
		kind !== "document" &&
		kind !== "sheet" &&
		kind !== "presentation"
	) {
		throw new Error("--kind must be document, sheet, or presentation");
	}
	return { workspaceId, kind, json };
}

export async function listWorkspaceOutputs(
	client: GatewayProjectionClient,
	{ workspaceId, kind, json }: OutputListRequest,
): Promise<string> {
	const response = await callGatewayTool(client, "os.list_os_output_library", {
		workspaceId,
		kind,
		limit: LIBRARY_LIMIT,
		_fields: [
			"items.output.id",
			"items.output.title",
			"items.output.kind",
			"items.output.updatedAt",
			"items.currentRevision.revision",
			"truncated",
		],
	});
	const parsed = LibraryPageSchema.safeParse(response);
	if (!parsed.success) {
		throw new Error("The gateway returned an unexpected workspace library");
	}
	const page = parsed.data;
	const outputs = page.items.map(
		({ output: { id, title, kind, updatedAt }, currentRevision }) => ({
			id,
			title,
			kind,
			revision: currentRevision.revision,
			updatedAt,
		}),
	);
	if (json)
		return JSON.stringify({ outputs, truncated: page.truncated }, null, 2);
	if (!outputs.length) return "No Outputs found in this workspace.";

	const rows = [
		["Id", "Title", "Kind", "Revision", "Last change"],
		...outputs.map(({ id, title, kind, revision, updatedAt }) => [
			id,
			stripVTControlCharacters(title).replace(/\s+/g, " ").trim(),
			kind,
			String(revision),
			updatedAt,
		]),
	];
	const widths = rows[0]!.map((_, i) =>
		Math.max(...rows.map((row) => row[i]!.length)),
	);
	const lines = rows.map((row) =>
		row
			.map((cell, i) => cell.padEnd(widths[i]!))
			.join("  ")
			.trimEnd(),
	);
	if (page.truncated) lines.push(`Showing the first ${LIBRARY_LIMIT} Outputs.`);
	return lines.join("\n");
}
