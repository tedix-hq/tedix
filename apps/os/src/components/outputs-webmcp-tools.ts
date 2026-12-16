import type { WebMcpToolDef } from "@tedix/webmcp-core/model-context";
import { buildDocumentTools } from "@/components/outputs-webmcp-document-tools";
import { buildFileTools } from "@/components/outputs-webmcp-file-tools";
import type { OutputsWebMcpDeps } from "@/components/outputs-webmcp-helpers";
import { buildSheetTool } from "@/components/outputs-webmcp-sheet-tools";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";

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

/** Build the Outputs-scope WebMCP tool set. Pure so tests can drive execute(). */
export function buildOutputsWebMcpTools(
	deps: OutputsWebMcpDeps = {},
): WebMcpToolDef[] {
	const { listOutputs, readOutput, patchSlides } = buildFileTools(deps);
	return [
		listOutputs,
		readOutput,
		...buildDocumentTools(deps),
		patchSlides,
		buildSheetTool(deps),
	];
}

/** Register the Outputs-scope WebMCP tools for the lifetime of an Outputs surface. */
export function useOutputsWebMcpTools(): void {
	// Invalidations resolve the app's one QueryClient (router context) at
	// execute time. Refreshing saved output queries does not replace edited live drafts.
	useWebMcpTools("outputs", () => buildOutputsWebMcpTools(), []);
}
