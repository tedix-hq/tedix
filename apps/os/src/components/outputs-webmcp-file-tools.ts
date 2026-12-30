import { outputsContract } from "@tedix/api-contract/contracts/os-workspaces-outputs";
import type {
	WebMcpToolDef,
	WebMcpToolResult,
} from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import { contentProjection } from "@/components/outputs-webmcp-documents";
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
	type OutputsApi,
	type OutputsWebMcpDeps,
} from "@/components/outputs-webmcp-helpers";
import { toWebMcpFailure } from "@/components/webmcp-execute";
import {
	contractInputSchema,
	deriveToolSchema,
} from "@/lib/webmcp/derive-schema";
import { optionalString } from "@tedix/worker-kit/text";

const DEFAULT_LIST_LIMIT = 25;
const MAX_LIST_LIMIT = 50;

type OutputsListInput = NonNullable<Parameters<OutputsApi["list"]>[0]>;
type PatchSlidesInput = NonNullable<Parameters<OutputsApi["patchSlides"]>[0]>;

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
		skipped: {
			type: "boolean",
			description:
				"True skips this slide when presenting, printing or exporting to PDF. False shows it. Omit on replace to keep the previous setting.",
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

export function buildFileTools(deps: OutputsWebMcpDeps): {
	listOutputs: WebMcpToolDef;
	readOutput: WebMcpToolDef;
	patchSlides: WebMcpToolDef;
} {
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

	const patchSlides: WebMcpToolDef = {
		name: "patch_slides",
		annotations: {
			readOnlyHint: false,
			untrustedContentHint: false,
			consequentialHint: true,
		},
		description:
			"Edit a presentation output slide-by-slide with ordered insert/replace/delete/move operations over the slide indexes read_output returns, as one saved compare-and-swap revision (this does not merge a live shared draft); pass read_output's `revision` as `expectedRevision`. Set canvas.elements[].link to an http, https or mailto address to link an entire text box, shape or picture.",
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

	return { listOutputs, readOutput, patchSlides };
}
