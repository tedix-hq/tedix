import * as z from "zod";
import {
	OsDocumentBlockSchema,
	OsDocumentLookSchema,
} from "@tedix/api-contract/schemas/os-output-document";
import {
	blocksFromRichText,
	markdownDocument,
} from "@tedix/api-contract/utils/os-document";
// The contract module is pure zod/oRPC metadata — safe at module scope (the
// import-inertness rule bans only the app-bootstrap modules).
import { outputsContract } from "@tedix/api-contract/contracts/os-workspaces-outputs";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type {
	WebMcpToolDef,
	WebMcpToolResult,
} from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import {
	describeBlockParameters,
	parseDocumentOps,
} from "@/components/outputs-webmcp-documents";
import {
	clientOptions,
	EXPECTED_REVISION_DESCRIPTION,
	invalidateOutputQueries,
	loadRuntime,
	MAX_PATCH_OPS,
	MISSING_EXPECTED_REVISION,
	outputDeepLink,
	requiredRevision,
	revisionWriteError,
	WORKSPACE_DRAFT_GUIDANCE,
	type OutputsWebMcpDeps,
} from "@/components/outputs-webmcp-helpers";
import {
	contractInputSchema,
	deriveToolSchema,
} from "@/lib/webmcp/derive-schema";
import { optionalString } from "@tedix/worker-kit/text";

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

const REVISE_OUTPUT_SCHEMA = deriveToolSchema(
	contractInputSchema(outputsContract.revise),
	{
		// `content` is remapped: the contract takes OsOutputContent; the tool
		// takes Markdown and parses it into a document body.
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
		pick: ["outputId", "expectedRevision", "note", "orientation"],
		require: ["expectedRevision"],
		override: {
			outputId: { description: "Document output id." },
			expectedRevision: { description: EXPECTED_REVISION_DESCRIPTION },
			note: { description: "Optional revision message describing the edit." },
		},
		extra: {
			ops: {
				type: "array",
				maxItems: MAX_PATCH_OPS,
				description:
					"Ordered edits to the evolving block list: insert at 0..length; replace or delete at existing indices. Omit when only changing orientation.",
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

export function buildDocumentTools(deps: OutputsWebMcpDeps): WebMcpToolDef[] {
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
		description: `Edit selected document blocks or change the whole document’s page orientation in one saved revision; read_output first for expectedRevision and any block indices. ${WORKSPACE_DRAFT_GUIDANCE}`,
		inputSchema: PATCH_DOCUMENT_SCHEMA,
		execute: async (args, executeOptions): Promise<WebMcpToolResult> => {
			try {
				const outputId = optionalString(args["outputId"]);
				if (!outputId) return webMcpError("outputId is required");
				const expectedRevision = requiredRevision(args["expectedRevision"]);
				if (expectedRevision === null) {
					return webMcpError(MISSING_EXPECTED_REVISION);
				}
				const orientation = OsDocumentLookSchema.shape.orientation.safeParse(
					args["orientation"],
				);
				if (!orientation.success)
					return webMcpError("orientation must be portrait or landscape");
				const rawOps = args["ops"];
				const ops =
					orientation.data &&
					(rawOps === undefined || (Array.isArray(rawOps) && !rawOps.length))
						? []
						: parseDocumentOps(rawOps);
				if (typeof ops === "string") return webMcpError(ops);
				const note = optionalString(args["note"])?.trim();
				const runtime = await loadRuntime();
				const result = await runtime.osApi.osWorkspaces.outputs.patchDocument(
					{
						outputId,
						ops,
						expectedRevision,
						...(orientation.data ? { orientation: orientation.data } : {}),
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
							? {
									blockCount: content.blocks.length,
									...(orientation.data && {
										orientation: content.appearance?.look?.orientation,
									}),
								}
							: {}),
					},
					outputDeepLink(outputId),
				);
			} catch (error) {
				return revisionWriteError(error);
			}
		},
	};

	return [reviseOutput, patchDocument];
}
