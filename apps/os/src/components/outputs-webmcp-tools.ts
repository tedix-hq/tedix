import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import * as z from "zod";
import { OsDocumentBlockSchema } from "@tedix/api-contract/schemas/os-workspaces";
import {
	blocksFromRichText,
	markdownDocument,
} from "@tedix/api-contract/utils/os-document";
import type { QueryClient } from "@tanstack/react-query";
// The contract module is pure zod/oRPC metadata — safe at module scope (the
// import-inertness rule bans only the app-bootstrap modules).
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import type {
	OsDocumentBlock,
	OsOutputContent,
} from "@tedix/api-contract/schemas/os-workspaces";
import type {
	WebMcpToolDef,
	WebMcpToolExecuteOptions,
	WebMcpToolResult,
} from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import { toWebMcpFailure } from "@/components/webmcp-execute";
import {
	contractInputSchema,
	deriveToolSchema,
} from "@/lib/webmcp/derive-schema";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";
import { errorMessage } from "@tedix/worker-kit/error-message";

/**
 * WebMCP tools for workspace Outputs: an in-page browser agent can list the
 * same durable revisioned deliverables the human sees in the Documents library,
 * read one as an editable markdown projection, and record a new revision
 * through the canonical CAS write path (`outputs.revise` with
 * `expectedRevision`). Successful writes invalidate the generated query keys.
 * They do not merge or acknowledge the workspace editor's live draft: an edited
 * room preserves its draft and requires review when a new saved version arrives.
 * Prefer collaboration proposals discovered through Code Mode for workspace edits.
 *
 * Full-body revision writes stay document-only on purpose: the document block
 * vocabulary supports a markdown projection;
 * replacing it can discard richer formatting absent from that projection.
 * Sheets and presentations are edited through the finer-grained
 * patch verbs instead — patch_slides, patch_document, and set_sheet_range —
 * which share the identical CAS write path; videos stay read-only.
 */

const DEFAULT_LIST_LIMIT = 25;
const MAX_LIST_LIMIT = 50;
const MAX_PATCH_OPS = 100;
const MAX_SHEET_COLUMNS = OS_SHEET_MAX_COLUMNS;
const MAX_SHEET_ROWS = OS_SHEET_MAX_ROWS;
const MAX_SHEET_RANGE_ROWS = 200;
const SHEET_PREVIEW_ROWS = 50;

type OutputsApi =
	(typeof import("@/lib/api"))["osApi"]["osWorkspaces"]["outputs"];
type OutputsListInput = NonNullable<Parameters<OutputsApi["list"]>[0]>;
type PatchSlidesInput = NonNullable<Parameters<OutputsApi["patchSlides"]>[0]>;
type PatchDocumentInput = NonNullable<
	Parameters<OutputsApi["patchDocument"]>[0]
>;
type DocumentPatchOp = PatchDocumentInput["ops"][number];
type SetSheetRangeInput = NonNullable<
	Parameters<OutputsApi["setSheetRange"]>[0]
>;
type SheetCell = SetSheetRangeInput["cells"][number][number];

export interface OutputsWebMcpDeps {
	/** Test seam; production resolves the app singleton at execute time. */
	queryClient?: QueryClient;
}

interface OutputsWebMcpRuntime {
	osApi: (typeof import("@/lib/api"))["osApi"];
	outputDetailQueryOptions: (typeof import("@/lib/os-query-options"))["outputDetailQueryOptions"];
	osQueryKeys: (typeof import("@/lib/os-query-options"))["osQueryKeys"];
	osQueryClient: QueryClient;
}

/**
 * The app modules the tools call into, loaded at execute time. Static value
 * imports of `@/lib/api`, `@/lib/os-query-options`, or `@/router` would drag
 * `window.location` reads and the whole generated route tree into every test
 * environment that imports a component using this hook — the narrow router
 * mocks in output-detail.test.tsx and outputs-page.test.tsx cannot satisfy
 * that. `vi.mock` still intercepts these dynamic imports, so tests keep their
 * seams.
 */
let runtimePromise: Promise<OutputsWebMcpRuntime> | null = null;

const clientOptions = (options?: WebMcpToolExecuteOptions) =>
	options?.signal ? ([{ signal: options.signal }] as const) : ([] as const);

function loadRuntime(): Promise<OutputsWebMcpRuntime> {
	runtimePromise ??= Promise.all([
		import("@/lib/api"),
		import("@/lib/os-query-options"),
		import("@/router"),
	]).then(([api, queryOptions, router]) => ({
		osApi: api.osApi,
		outputDetailQueryOptions: queryOptions.outputDetailQueryOptions,
		osQueryKeys: queryOptions.osQueryKeys,
		osQueryClient: router.osQueryClient,
	}));
	return runtimePromise;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function outputDeepLink(id: string): string {
	return `/outputs/${id}`;
}

function isRevisionConflict(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "CONFLICT" || /conflict/i.test(errorMessage(error));
}

/** Shared failure mapping for every CAS revision write. */
function revisionWriteError(error: unknown): WebMcpToolResult {
	if (isRevisionConflict(error)) {
		return webMcpError(
			`Revision conflict — someone saved a newer revision, so nothing was written. Re-read the output with read_output to get the fresh revision, reapply your edit, and revise again. (${errorMessage(error)})`,
		);
	}
	return toWebMcpFailure(error);
}

function requiredRevision(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 1
		? value
		: null;
}

const MISSING_EXPECTED_REVISION =
	"expectedRevision is required: call read_output and pass its `revision` value";

function nonNegativeInt(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 0
		? value
		: null;
}

type OutputRefreshStatus =
	| { cacheReconciled: true }
	| { cacheReconciled: false; note: string };

/** Invalidate generated keys without turning a confirmed write into a failure. */
async function invalidateOutputQueries(
	runtime: OutputsWebMcpRuntime,
	deps: OutputsWebMcpDeps,
	outputId: string,
): Promise<OutputRefreshStatus> {
	const queryClient = deps.queryClient ?? runtime.osQueryClient;
	try {
		await Promise.all([
			queryClient.invalidateQueries({
				queryKey: runtime.outputDetailQueryOptions(outputId).queryKey,
			}),
			queryClient.invalidateQueries({
				queryKey: runtime.osQueryKeys.outputs(),
			}),
		]);
		return { cacheReconciled: true };
	} catch (error) {
		return {
			cacheReconciled: false,
			note: `The output revision is confirmed; refreshing the local view failed (${errorMessage(error)}). Do not retry the write; read the output again or reload to see it.`,
		};
	}
}

/** Project the stable document block vocabulary to editable markdown. */
export function documentBlocksToMarkdown(
	blocks: readonly OsDocumentBlock[],
): string {
	return blocks
		.map((block) => {
			switch (block.type) {
				case "heading":
					return `${"#".repeat(block.level)} ${block.text}`;
				case "paragraph":
					return block.text;
				case "list":
					return block.items
						.map((item, index) =>
							block.ordered ? `${index + 1}. ${item}` : `- ${item}`,
						)
						.join("\n");
				case "code":
					return `\`\`\`${block.language ?? ""}\n${block.text}\n\`\`\``;
				case "table":
					return [block.headers, ...block.rows]
						.map(
							(row, i) =>
								`| ${row
									.map((cell) =>
										cell
											.replace(/\\/g, "\\\\")
											.replace(/\|/g, "\\|")
											.replace(/\r\n|[\r\n]/g, "<br>"),
									)
									.join(" | ")} |` +
								(i === 0
									? `\n| ${block.headers.map(() => "---").join(" | ")} |`
									: ""),
						)
						.join("\n");
				case "checklist":
					return block.items
						.map((item) => `- [${item.checked ? "x" : " "}] ${item.text}`)
						.join("\n");
				case "workspaceFile":
					return "[Workspace file]";
				case "divider":
					return "---";
				case "callout":
					return `> ${block.text}`;
				case "toggle":
					return `### ${block.summary}\n\n${block.text}`;
				case "quote":
					return block.text
						.split("\n")
						.map((line) => `> ${line}`)
						.join("\n");
			}
		})
		.join("\n\n");
}

export function markdownToDocumentBlocks(markdown: string): OsDocumentBlock[] {
	return blocksFromRichText(markdownDocument(markdown));
}

/**
 * Convert patch_document's simplified block shape ({ kind, text/items, … })
 * into a real OsDocumentBlock, applying the exact truncation bounds
 * {@link markdownToDocumentBlocks} applies — the module's one
 * block-construction path, just fed structured fields instead of markdown
 * lines. New structural blocks use the canonical schema.
 */
function simplifiedBlockToDocumentBlock(
	value: unknown,
): OsDocumentBlock | null {
	if (typeof value !== "object" || value === null) return null;
	const block = value as Record<string, unknown>;
	const text = typeof block["text"] === "string" ? block["text"] : "";
	switch (block["kind"]) {
		case "heading": {
			if (text.trim() === "") return null;
			const rawLevel =
				typeof block["level"] === "number" ? Math.trunc(block["level"]) : 2;
			return {
				type: "heading",
				level: Math.min(Math.max(rawLevel, 1), 4),
				text: text.trim().slice(0, 2_000),
			};
		}
		case "paragraph":
			if (text === "") return null;
			return { type: "paragraph", text: text.slice(0, 20_000) };
		case "list": {
			const items = Array.isArray(block["items"])
				? block["items"].filter(
						(item): item is string => typeof item === "string",
					)
				: [];
			if (items.length === 0) return null;
			return {
				type: "list",
				ordered: block["ordered"] === true,
				items: items.slice(0, 200).map((item) => item.trim().slice(0, 2_000)),
			};
		}
		case "code": {
			const language = optionalString(block["language"]);
			return {
				type: "code",
				...(language ? { language: language.slice(0, 60) } : {}),
				text: text.slice(0, 40_000),
			};
		}
		case "quote":
			if (text === "") return null;
			return { type: "quote", text: text.slice(0, 20_000) };
		default: {
			const parsed = OsDocumentBlockSchema.safeParse({
				...block,
				type: block["kind"],
			});
			return parsed.success ? parsed.data : null;
		}
	}
}

/** Parse patch_document's ops into real contract ops; string on failure. */
function parseDocumentOps(value: unknown): DocumentPatchOp[] | string {
	if (!Array.isArray(value) || value.length === 0) {
		return "ops is required: a non-empty array of insert/replace/delete block operations";
	}
	if (value.length > MAX_PATCH_OPS) {
		return `ops has ${value.length} operations — apply at most ${MAX_PATCH_OPS} per call`;
	}
	const ops: DocumentPatchOp[] = [];
	for (const [opIndex, raw] of value.entries()) {
		if (typeof raw !== "object" || raw === null) {
			return `ops[${opIndex}] must be an object with an \`op\` field`;
		}
		const entry = raw as Record<string, unknown>;
		const index = nonNegativeInt(entry["index"]);
		if (index === null) {
			return `ops[${opIndex}].index must be a non-negative integer block index`;
		}
		const op = entry["op"];
		if (op === "delete") {
			ops.push({ op, index });
			continue;
		}
		if (op === "insert" || op === "replace") {
			const block = simplifiedBlockToDocumentBlock(entry["block"]);
			if (!block) {
				return `ops[${opIndex}].block must be a simplified block — { kind: "heading"|"paragraph"|"list"|"code"|"quote" } with its text (or items for a list)`;
			}
			ops.push({ op, index, block });
			continue;
		}
		return `ops[${opIndex}].op must be "insert", "replace", or "delete"`;
	}
	return ops;
}

/** Validate set_sheet_range's rectangle client-side; string on failure. */
function parseSheetCells(value: unknown): SheetCell[][] | string {
	if (!Array.isArray(value) || value.length === 0) {
		return "cells is required: a non-empty 2-D array — rows of string|number|boolean|null cells";
	}
	if (value.length > MAX_SHEET_RANGE_ROWS) {
		return `cells has ${value.length} rows — write at most ${MAX_SHEET_RANGE_ROWS} rows per call (split larger writes; the sheet itself caps at ${MAX_SHEET_ROWS} rows)`;
	}
	const cells: SheetCell[][] = [];
	for (const [rowIndex, row] of value.entries()) {
		if (!Array.isArray(row) || row.length === 0) {
			return `cells[${rowIndex}] must be a non-empty array of cells`;
		}
		if (row.length > MAX_SHEET_COLUMNS) {
			return `cells[${rowIndex}] has ${row.length} cells — a sheet holds at most ${MAX_SHEET_COLUMNS} columns`;
		}
		const parsed: SheetCell[] = [];
		for (const [cellIndex, cell] of row.entries()) {
			if (
				cell === null ||
				typeof cell === "number" ||
				typeof cell === "boolean"
			) {
				parsed.push(cell);
				continue;
			}
			if (typeof cell === "string") {
				if (cell.length > 4_000) {
					return `cells[${rowIndex}][${cellIndex}] is longer than the 4000-character cell cap`;
				}
				parsed.push(cell);
				continue;
			}
			return `cells[${rowIndex}][${cellIndex}] must be a string, number, boolean, or null`;
		}
		cells.push(parsed);
	}
	return cells;
}

/**
 * The agent-editable projection of one output's current revision body.
 * Presentations and sheets are projected with the indexes/coordinates the
 * patch verbs address (slide `index`; zero-based row/column origins), and a
 * sheet's rows are bounded to a preview so a large grid cannot flood a turn.
 */
function contentProjection(content: OsOutputContent): Record<string, unknown> {
	switch (content.kind) {
		case "document":
			return { contentMarkdown: documentBlocksToMarkdown(content.blocks) };
		case "presentation":
			return {
				slideCount: content.slides.length,
				slides: content.slides.map((slide, index) => ({
					index,
					title: slide.title,
					bullets: slide.bullets,
					...(slide.notes !== undefined ? { notes: slide.notes } : {}),
				})),
			};
		case "sheet":
			return {
				columns: content.columns,
				rowCount: content.rows.length,
				rows: content.rows.slice(0, SHEET_PREVIEW_ROWS),
				...(content.rows.length > SHEET_PREVIEW_ROWS
					? { rowsTruncated: true }
					: {}),
			};
		default:
			return { content };
	}
}

/**
 * Tool-facing description overlay for the CAS guard: it tells the browser
 * agent HOW to obtain the value (read_output), which the contract's own
 * description does not.
 */
const EXPECTED_REVISION_DESCRIPTION =
	"Saved revision from read_output; concurrent saves cause a conflict, so reread before retrying; excludes unsaved shared drafts." as const;

const WORKSPACE_DRAFT_GUIDANCE =
	"For reviewable workspace edits prefer collaboration proposals via Tedix Code Mode; direct saves preserve unsaved shared drafts separately for comparison.";

/** Mirrors OsPresentationSlideOutlineSchema: the semantic slide the router lays out. */
const SLIDE_OUTLINE_SCHEMA = {
	type: "object",
	properties: {
		title: {
			type: "string",
			minLength: 1,
			maxLength: 300,
			description: "Slide heading, for example Supplier update.",
		},
		bullets: {
			type: "array",
			maxItems: 30,
			items: { type: "string", maxLength: 2000 },
			description: "Slide bullet lines, top to bottom.",
		},
		notes: {
			type: "string",
			maxLength: 10_000,
			description:
				"Speaker notes; a replace that omits it clears the slide's notes.",
		},
	},
	required: ["title"],
} as const;

const BLOCK_PARAMETER_DESCRIPTIONS: Record<string, string> = {
	kind: "Block kind selected from the declared constants, for example paragraph or heading.",
	level: "Heading depth from 1 to 4; for example 2 for a section heading.",
	text: "Block or checklist text, for example Supplier replied.",
	language:
		"Optional code language, for example typescript for a TypeScript code block.",
	ordered: "true creates a numbered list; false creates bullet points.",
	items:
		"List entries in display order; checklist entries contain text and checked.",
	headers: "Table column headings in order, for example [Supplier, Status].",
	rows: "Table body rows, each containing cells in header order.",
	align: "Optional column alignments from the item enum, one per column.",
	widths: "Optional column widths in pixels, one per column.",
	summary: "Visible details heading, for example Supporting notes.",
	checked: "true marks a checklist entry complete; false leaves it open.",
	workspaceId: "UUID of the workspace that owns the referenced file.",
	resourceId: "UUID of the workspace file resource to reference.",
};

function describeBlockParameters(node: Record<string, unknown>): void {
	for (const [key, value] of Object.entries(node.properties ?? {})) {
		const property = value as Record<string, unknown>;
		property.description = BLOCK_PARAMETER_DESCRIPTIONS[key];
	}
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const entry of value) {
				if (entry && typeof entry === "object") describeBlockParameters(entry);
			}
		} else if (value && typeof value === "object") {
			describeBlockParameters(value as Record<string, unknown>);
		}
	}
}

/** The simplified block vocabulary patch_document accepts (kind + text/items). */
const DOCUMENT_BLOCK_SCHEMA = {
	oneOf: OsDocumentBlockSchema.options.map((option) => {
		const schema = z.toJSONSchema(option, { io: "input" });
		const { type, ...properties } = schema.properties ?? {};
		delete schema.$schema;
		const projected = {
			...schema,
			properties: { kind: type, ...properties },
			required: (schema.required ?? []).map((key) =>
				key === "type" ? "kind" : key,
			),
		};
		describeBlockParameters(projected);
		return projected;
	}),
};

// ── Derived CAS write schemas ────────────────────────────────────────────────
// Each derives its shared fields (outputId, expectedRevision, note — and
// set_sheet_range's whole rectangle) from the owning contract input, so caps
// and formats track the contract. Deliberate overlay on every one:
// expectedRevision is tool-REQUIRED while the contract keeps it optional (the
// unconditional-append path is not exposed to the browser agent), and the
// remapped fields (markdown `content`, the simplified op unions) stay
// hand-written extras because they are tool-surface projections, not contract
// shapes.

const outputsContract = osWorkspacesContract.outputs;

const REVISE_OUTPUT_SCHEMA = deriveToolSchema(
	contractInputSchema(outputsContract.revise),
	{
		// `content` is remapped: the contract takes OsOutputContent; the tool
		// takes markdown and converts via markdownToDocumentBlocks.
		pick: ["outputId", "expectedRevision", "note"],
		require: ["content", "expectedRevision"],
		override: {
			outputId: { description: "Document output id." },
			expectedRevision: { description: EXPECTED_REVISION_DESCRIPTION },
			note: { description: "Optional revision message describing the edit." },
		},
		extra: {
			content: {
				type: "string",
				maxLength: 200_000,
				description:
					"Full replacement Markdown, including unchanged sections; supports headings, GFM tables, checklists, nested lists, code, quotes and links.",
			},
		},
	},
);

const PATCH_DOCUMENT_SCHEMA = deriveToolSchema(
	contractInputSchema(outputsContract.patchDocument),
	{
		// `ops` is remapped: the tool accepts the simplified block vocabulary
		// ({ kind, text/items }) and converts via simplifiedBlockToDocumentBlock.
		pick: ["outputId", "expectedRevision", "note"],
		require: ["ops", "expectedRevision"],
		override: {
			outputId: { description: "Document output id." },
			expectedRevision: { description: EXPECTED_REVISION_DESCRIPTION },
			note: { description: "Optional revision message describing the edit." },
		},
		extra: {
			ops: {
				type: "array",
				minItems: 1,
				maxItems: MAX_PATCH_OPS,
				description:
					"Ordered edits to the evolving block list: insert at 0..length; replace or delete at existing indices, for example index 0 for the first block.",
				items: {
					oneOf: [
						{
							type: "object",
							properties: {
								op: {
									const: "insert",
									description:
										"insert adds a new entry at index, shifting later entries forward.",
								},
								index: {
									type: "integer",
									minimum: 0,
									description:
										"Zero-based index in the evolving list, for example 0 for the first entry; insert also accepts the list length.",
								},
								block: {
									...DOCUMENT_BLOCK_SCHEMA,
									description:
										"Complete block to insert or replace, selected by kind; for example {kind: paragraph, text: Supplier replied}.",
								},
							},
							required: ["op", "index", "block"],
						},
						{
							type: "object",
							properties: {
								op: {
									const: "replace",
									description:
										"replace overwrites the existing entry at index.",
								},
								index: {
									type: "integer",
									minimum: 0,
									description:
										"Zero-based index in the evolving list, for example 0 for the first entry; insert also accepts the list length.",
								},
								block: {
									...DOCUMENT_BLOCK_SCHEMA,
									description:
										"Complete block to insert or replace, selected by kind; for example {kind: paragraph, text: Supplier replied}.",
								},
							},
							required: ["op", "index", "block"],
						},
						{
							type: "object",
							properties: {
								op: {
									const: "delete",
									description: "delete removes the existing entry at index.",
								},
								index: {
									type: "integer",
									minimum: 0,
									description:
										"Zero-based index in the evolving list, for example 0 for the first entry; insert also accepts the list length.",
								},
							},
							required: ["op", "index"],
						},
					],
				},
			},
		},
	},
);

const PATCH_SLIDES_SCHEMA = deriveToolSchema(
	contractInputSchema(outputsContract.patchSlides),
	{
		// `ops` mirrors OsPresentationPatchOpSchema by hand (SLIDE_OUTLINE_SCHEMA
		// is the tool's projection of the slide outline); parity tests guard it.
		pick: ["outputId", "expectedRevision", "note"],
		require: ["ops", "expectedRevision"],
		override: {
			outputId: { description: "Presentation output id." },
			expectedRevision: { description: EXPECTED_REVISION_DESCRIPTION },
			note: { description: "Optional revision message describing the edit." },
		},
		extra: {
			ops: {
				type: "array",
				minItems: 1,
				maxItems: MAX_PATCH_OPS,
				description:
					"Ordered edits to the evolving slide list: insert at 0..length; replace, delete and move at existing indices, for example index 0 for the first slide.",
				items: {
					oneOf: [
						{
							type: "object",
							properties: {
								op: {
									const: "insert",
									description:
										"insert adds a new entry at index, shifting later entries forward.",
								},
								index: {
									type: "integer",
									minimum: 0,
									description:
										"Zero-based index in the evolving list, for example 0 for the first entry; insert also accepts the list length.",
								},
								slide: {
									...SLIDE_OUTLINE_SCHEMA,
									description:
										"Complete slide outline to insert or replace; omitted notes clear existing notes on replacement.",
								},
							},
							required: ["op", "index", "slide"],
						},
						{
							type: "object",
							properties: {
								op: {
									const: "replace",
									description:
										"replace overwrites the existing entry at index.",
								},
								index: {
									type: "integer",
									minimum: 0,
									description:
										"Zero-based index in the evolving list, for example 0 for the first entry; insert also accepts the list length.",
								},
								slide: {
									...SLIDE_OUTLINE_SCHEMA,
									description:
										"Complete slide outline to insert or replace; omitted notes clear existing notes on replacement.",
								},
							},
							required: ["op", "index", "slide"],
						},
						{
							type: "object",
							properties: {
								op: {
									const: "delete",
									description: "delete removes the existing entry at index.",
								},
								index: {
									type: "integer",
									minimum: 0,
									description:
										"Zero-based index in the evolving list, for example 0 for the first entry; insert also accepts the list length.",
								},
							},
							required: ["op", "index"],
						},
						{
							type: "object",
							properties: {
								op: {
									const: "move",
									description:
										"move relocates the entry from one existing index to another.",
								},
								from: {
									type: "integer",
									minimum: 0,
									description:
										"Existing zero-based slide index to move, for example 0 for the first slide.",
								},
								to: {
									type: "integer",
									minimum: 0,
									description:
										"Existing zero-based destination index, for example 2 to move to the third slide.",
								},
							},
							required: ["op", "from", "to"],
						},
					],
				},
			},
		},
	},
);

const SET_SHEET_RANGE_SCHEMA = deriveToolSchema(
	contractInputSchema(outputsContract.setSheetRange),
	{
		// The whole rectangle is contract-shaped, so `cells` (row/column caps,
		// the 4000-char string cell cap) derives directly.
		pick: [
			"outputId",
			"startRow",
			"startColumn",
			"cells",
			"expectedRevision",
			"note",
		],
		require: ["expectedRevision"],
		override: {
			outputId: { description: "Sheet output id." },
			startRow: {
				description: "Zero-based row the rectangle's first row lands on.",
			},
			startColumn: {
				description:
					"Zero-based column the rectangle's first cell lands on; the rectangle must fit the sheet's current column count.",
			},
			cells: {
				description: `Rows of cell values, written top-to-bottom from (startRow, startColumn). Max ${MAX_SHEET_RANGE_ROWS} rows per call and ${MAX_SHEET_COLUMNS} cells per row; the sheet caps at ${MAX_SHEET_ROWS} rows.`,
			},
			expectedRevision: { description: EXPECTED_REVISION_DESCRIPTION },
			note: { description: "Optional revision message describing the edit." },
		},
	},
);

/** Build the Outputs-scope WebMCP tool set. Pure so tests can drive execute(). */
export function buildOutputsWebMcpTools(
	deps: OutputsWebMcpDeps = {},
): WebMcpToolDef[] {
	const listOutputs: WebMcpToolDef = {
		name: "list_outputs",
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		description:
			"List the organization's Tedix OS outputs — durable revisioned documents, sheets, presentations, and videos — as the compact rows the human sees in the Documents library.",
		inputSchema: {
			type: "object",
			properties: {
				workspaceId: {
					type: "string",
					format: "uuid",
					description: "Filter to outputs grouped under one workspace.",
				},
				limit: {
					type: "integer",
					minimum: 1,
					maximum: MAX_LIST_LIMIT,
					description: `Rows to return (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT}).`,
				},
			},
		},
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const { osApi } = await loadRuntime();
				const rawLimit =
					typeof args["limit"] === "number"
						? args["limit"]
						: DEFAULT_LIST_LIMIT;
				const limit = Math.min(
					Math.max(Math.trunc(rawLimit), 1),
					MAX_LIST_LIMIT,
				);
				const input = {
					limit,
					...(optionalString(args["workspaceId"])
						? { workspaceId: args["workspaceId"] }
						: {}),
				} as OutputsListInput;
				const result = await osApi.osWorkspaces.outputs.list(
					input,
					...clientOptions(executeOptions),
				);
				return webMcpResult({
					items: result.items.map((output) => ({
						id: output.id,
						title: output.title,
						kind: output.kind,
						status: output.status,
						workspaceId: output.workspaceId,
						updatedAt: output.updatedAt,
						deepLink: outputDeepLink(output.id),
					})),
					truncated: result.truncated,
				});
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	const readOutput: WebMcpToolDef = {
		name: "read_output",
		annotations: { readOnlyHint: true, untrustedContentHint: true },
		description:
			"Read one Tedix OS output with its current revision: documents return an editable markdown projection, presentations their indexed slide outlines (title/bullets/notes), sheets their columns plus a preview of up to 50 rows with zero-based coordinates — pass the returned `revision` as `expectedRevision` when writing.",
		inputSchema: {
			type: "object",
			properties: {
				outputId: {
					type: "string",
					format: "uuid",
					description: "Output id.",
				},
			},
			required: ["outputId"],
		},
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const outputId = optionalString(args["outputId"]);
				if (!outputId) return webMcpError("outputId is required");
				const { osApi } = await loadRuntime();
				const { output, currentRevision } =
					await osApi.osWorkspaces.outputs.get(
						{ outputId },
						...clientOptions(executeOptions),
					);
				return webMcpResult(
					{
						id: output.id,
						title: output.title,
						kind: output.kind,
						status: output.status,
						workspaceId: output.workspaceId,
						updatedAt: output.updatedAt,
						revision: currentRevision.revision,
						revisionNote: currentRevision.note,
						...contentProjection(currentRevision.content),
					},
					outputDeepLink(output.id),
				);
			} catch (error) {
				return toWebMcpFailure(error);
			}
		},
	};

	const reviseOutput: WebMcpToolDef = {
		name: "revise_output",
		annotations: {
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		},
		description: `Replace a document with Markdown when rewriting its saved body; read_output first for expectedRevision, and include unchanged sections because replacement may discard rich formatting. ${WORKSPACE_DRAFT_GUIDANCE}`,
		inputSchema: REVISE_OUTPUT_SCHEMA,
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const outputId = optionalString(args["outputId"]);
				if (!outputId) return webMcpError("outputId is required");
				if (typeof args["content"] !== "string") {
					return webMcpError(
						"content is required and must be a markdown string",
					);
				}
				const expectedRevision = requiredRevision(args["expectedRevision"]);
				if (expectedRevision === null) {
					return webMcpError(MISSING_EXPECTED_REVISION);
				}
				const richText = markdownDocument(args["content"]);
				const blocks = blocksFromRichText(richText);
				// Keep the parsed tree so nested lists and inline cell formatting survive.
				const content: OsOutputContent = {
					kind: "document",
					blocks,
					richText,
				};
				const note = optionalString(args["note"])?.trim();
				const runtime = await loadRuntime();
				const result = await runtime.osApi.osWorkspaces.outputs.revise(
					{
						outputId,
						content,
						expectedRevision,
						...(note ? { note } : {}),
					},
					...clientOptions(executeOptions),
				);
				const refreshStatus = await invalidateOutputQueries(
					runtime,
					deps,
					outputId,
				);
				return webMcpResult(
					{ outputId, revision: result.revision.revision, ...refreshStatus },
					outputDeepLink(outputId),
				);
			} catch (error) {
				return revisionWriteError(error);
			}
		},
	};

	const patchDocument: WebMcpToolDef = {
		name: "patch_document",
		annotations: {
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		},
		description: `Edit selected document blocks with ordered insert/replace/delete operations in one saved revision; read_output first for block indices and expectedRevision. ${WORKSPACE_DRAFT_GUIDANCE}`,
		inputSchema: PATCH_DOCUMENT_SCHEMA,
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const outputId = optionalString(args["outputId"]);
				if (!outputId) return webMcpError("outputId is required");
				const expectedRevision = requiredRevision(args["expectedRevision"]);
				if (expectedRevision === null) {
					return webMcpError(MISSING_EXPECTED_REVISION);
				}
				const ops = parseDocumentOps(args["ops"]);
				if (typeof ops === "string") return webMcpError(ops);
				const note = optionalString(args["note"])?.trim();
				const runtime = await loadRuntime();
				const result = await runtime.osApi.osWorkspaces.outputs.patchDocument(
					{
						outputId,
						ops,
						expectedRevision,
						...(note ? { note } : {}),
					},
					...clientOptions(executeOptions),
				);
				const refreshStatus = await invalidateOutputQueries(
					runtime,
					deps,
					outputId,
				);
				const content = result.revision.content;
				return webMcpResult(
					{
						outputId,
						revision: result.revision.revision,
						...refreshStatus,
						opsApplied: ops.length,
						...(content.kind === "document"
							? { blockCount: content.blocks.length }
							: {}),
					},
					outputDeepLink(outputId),
				);
			} catch (error) {
				return revisionWriteError(error);
			}
		},
	};

	const patchSlides: WebMcpToolDef = {
		name: "patch_slides",
		annotations: {
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		},
		description:
			"Edit a presentation output slide-by-slide with ordered insert/replace/delete/move operations over the slide indexes read_output returns, as one saved compare-and-swap revision (this does not merge a live shared draft); pass read_output's `revision` as `expectedRevision`.",
		inputSchema: PATCH_SLIDES_SCHEMA,
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const outputId = optionalString(args["outputId"]);
				if (!outputId) return webMcpError("outputId is required");
				const expectedRevision = requiredRevision(args["expectedRevision"]);
				if (expectedRevision === null) {
					return webMcpError(MISSING_EXPECTED_REVISION);
				}
				const rawOps = args["ops"];
				if (!Array.isArray(rawOps) || rawOps.length === 0) {
					return webMcpError(
						"ops is required: a non-empty array of insert/replace/delete/move slide operations",
					);
				}
				if (rawOps.length > MAX_PATCH_OPS) {
					return webMcpError(
						`ops has ${rawOps.length} operations — apply at most ${MAX_PATCH_OPS} per call`,
					);
				}
				const note = optionalString(args["note"])?.trim();
				const runtime = await loadRuntime();
				const result = await runtime.osApi.osWorkspaces.outputs.patchSlides(
					{
						outputId,
						// The op union is validated server-side against
						// OsPresentationPatchOpSchema; the inputSchema above mirrors it.
						ops: rawOps as PatchSlidesInput["ops"],
						expectedRevision,
						...(note ? { note } : {}),
					},
					...clientOptions(executeOptions),
				);
				const refreshStatus = await invalidateOutputQueries(
					runtime,
					deps,
					outputId,
				);
				const content = result.revision.content;
				return webMcpResult(
					{
						outputId,
						revision: result.revision.revision,
						...refreshStatus,
						opsApplied: rawOps.length,
						...(content.kind === "presentation"
							? { slideCount: content.slides.length }
							: {}),
					},
					outputDeepLink(outputId),
				);
			} catch (error) {
				return revisionWriteError(error);
			}
		},
	};

	const setSheetRange: WebMcpToolDef = {
		name: "set_sheet_range",
		annotations: {
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		},
		description:
			"Write a rectangle of cells into a sheet output at zero-based numeric coordinates (startRow, startColumn — no A1 notation) as one saved compare-and-swap revision (this does not merge a live shared draft); the rectangle must fit the sheet's existing columns (max 702), at most 200 rows per call within the 50,000-row sheet cap, and pass read_output's `revision` as `expectedRevision`.",
		inputSchema: SET_SHEET_RANGE_SCHEMA,
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const outputId = optionalString(args["outputId"]);
				if (!outputId) return webMcpError("outputId is required");
				const expectedRevision = requiredRevision(args["expectedRevision"]);
				if (expectedRevision === null) {
					return webMcpError(MISSING_EXPECTED_REVISION);
				}
				const startRow = nonNegativeInt(args["startRow"]);
				const startColumn = nonNegativeInt(args["startColumn"]);
				if (startRow === null || startColumn === null) {
					return webMcpError(
						"startRow and startColumn are required zero-based non-negative integers (numeric coordinates, not A1 notation)",
					);
				}
				const cells = parseSheetCells(args["cells"]);
				if (typeof cells === "string") return webMcpError(cells);
				const note = optionalString(args["note"])?.trim();
				const runtime = await loadRuntime();
				const result = await runtime.osApi.osWorkspaces.outputs.setSheetRange(
					{
						outputId,
						startRow,
						startColumn,
						cells,
						expectedRevision,
						...(note ? { note } : {}),
					},
					...clientOptions(executeOptions),
				);
				const refreshStatus = await invalidateOutputQueries(
					runtime,
					deps,
					outputId,
				);
				const content = result.revision.content;
				return webMcpResult(
					{
						outputId,
						revision: result.revision.revision,
						...refreshStatus,
						rowsWritten: cells.length,
						...(content.kind === "sheet"
							? { rowCount: content.rows.length }
							: {}),
					},
					outputDeepLink(outputId),
				);
			} catch (error) {
				return revisionWriteError(error);
			}
		},
	};

	return [
		listOutputs,
		readOutput,
		reviseOutput,
		patchDocument,
		patchSlides,
		setSheetRange,
	];
}

/** Register the Outputs-scope WebMCP tools for the lifetime of an Outputs surface. */
export function useOutputsWebMcpTools(): void {
	// Invalidations resolve the app's one QueryClient (router context) at
	// execute time. Refreshing saved output queries does not replace edited live drafts.
	useWebMcpTools("outputs", () => buildOutputsWebMcpTools(), []);
}
