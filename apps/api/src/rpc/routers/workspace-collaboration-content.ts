import type { ZodType } from "zod";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import type { OsCollaborationProposalRow } from "@tedix/db/schema/os-collaboration-proposals";
import { requireSavableText } from "../../lib/savable-text";
import { validateAppSource } from "../../services/os-app-validation";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireGadget, requireOutput } from "./workspace-guards";

function parseProposalBody<T>(schema: ZodType<T>, content: unknown): T {
	const result = schema.safeParse(content);
	if (result.success) return result.data;
	const issue = result.error.issues[0];
	const path = issue?.path.join(".");
	throw createError(
		ErrorCodes.BAD_REQUEST,
		`Invalid proposal body${path ? ` at ${path}` : ""}: ${issue?.message ?? "does not match the expected shape"}`,
	);
}

export async function validateProposalContent(
	context: BaseContext,
	proposal: Pick<
		OsCollaborationProposalRow,
		"documentType" | "documentId" | "workspaceId"
	>,
	content: JsonValue,
): Promise<unknown> {
	requireSavableText({ content });
	if (proposal.documentType === "gadget") {
		await requireGadget(context, proposal.workspaceId, proposal.documentId);
		// A runtime app's draft carries its files beside the manifest; every
		// other app proposes a bare manifest. The two shapes never mix.
		const isDraft =
			typeof content === "object" &&
			content !== null &&
			!Array.isArray(content) &&
			"manifest" in content &&
			"files" in content;
		const draft = isDraft
			? parseProposalBody(OsAppDraftContentSchema, content)
			: {
					manifest: parseProposalBody(OsGadgetManifestSchema, content),
					files: undefined,
				};
		// The blueprint release pin is set only by createBlueprintAppUpdate,
		// never taken from client content.
		if ("sourceBlueprintRevisionId" in draft)
			delete draft.sourceBlueprintRevisionId;
		if ("conflictingPaths" in draft) delete draft.conflictingPaths;
		if (isAppRuntimeManifest(draft.manifest) !== Boolean(draft.files)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				draft.files
					? "Only a runtime app (entry tedix:runtime/v1) proposes files"
					: "A runtime app proposal carries its files beside the manifest",
			);
		}
		if (draft.files)
			await validateAppSource(
				context.env,
				draft.files,
				draft.manifest.config?.compatibilityDate,
			);
		return draft.files ? draft : draft.manifest;
	}
	const output = await requireOutput(context, proposal.documentId);
	if (output.workspaceId !== proposal.workspaceId) {
		throw createError(ErrorCodes.NOT_FOUND, "OS output not found in workspace");
	}
	// Proposal bodies are drafts; they take the stored shape when a proposal
	// is accepted into a revision.
	const parsed = parseProposalBody(OsOutputContentInputSchema, content);
	if (parsed.kind !== output.kind) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Proposal body is ${parsed.kind} but the output is ${output.kind}`,
		);
	}
	return canonicalizeOutputContent(parsed);
}
