import { fields, nestedId, revisionNumber } from "./os-audit-extract";
import {
	appliedBlueprintWorkspaceId,
	blueprintApplicationMetadata,
	blueprintNameMetadata,
	createdProposalTarget,
	executionArchiveMetadata,
	executionCopyMetadata,
	executionExportMetadata,
	executionGadgetId,
	gadgetExecutionMetadata,
	galleryBlueprintMetadata,
	galleryWorkspaceMetadata,
	inputBlueprintId,
	inputGadgetId,
	instantiatedBlueprintMetadata,
	instantiatedWorkspaceMetadata,
	outputBlueprintId,
	outputGadgetId,
	outputPatchMetadata,
	outputPatchOpsMetadata,
	outputPatchTarget,
	outputRecordId,
	proposalDecisionMetadata,
	proposalId,
} from "./os-audit-workspace-content-extract";
import { outputWorkspaceId } from "./os-audit-workspace-extract";
import type { OsAuditRegistry, OsAuditSpec } from "./os-audit";
import { optionalString } from "@tedix/worker-kit/text";

/**
 * Gadget runs and their settlement are keyed on the GADGET id under
 * `os_gadget_execution`, not on the execution id: the reader has no prefix,
 * action or time filter, so keying on the gadget makes one call return that
 * gadget's whole execution-governance history. The execution id travels in
 * metadata.
 */
function editableCopyIds(output: Record<string, unknown>) {
	return Array.isArray(output.files)
		? output.files.flatMap((file) => {
				const id = optionalString(fields(file).copyId);
				return id ? [id] : [];
			})
		: [];
}

const EXECUTION_RESOURCE = "os_gadget_execution";

const outputMutationIds: OsAuditSpec["resourceId"] = (frame) =>
	Array.isArray(frame.output.applied)
		? frame.output.applied.flatMap((entry) => {
				const id = optionalString(fields(fields(entry).output).id);
				return id ? [id] : [];
			})
		: outputRecordId(frame);

/** The file's name, so the log still says what it was after it is gone. */
const outputMutationTitle: OsAuditSpec["metadata"] = ({ output }, id) => {
	const applied = Array.isArray(output.applied)
		? output.applied.find((entry) => fields(fields(entry).output).id === id)
		: output;
	return { title: fields(fields(applied).output).title };
};

/** Gadget, output, collaboration and blueprint verbs of `OS_WORKSPACES_AUDIT`. */
export const OS_WORKSPACE_CONTENT_AUDIT: OsAuditRegistry = {
	"gadgets.addTemplate": {
		action: "os.gadget.template_added",
		resourceType: "os_gadget",
		resourceId: outputGadgetId,
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			blueprintId: input.blueprintId,
			revisionId: nestedId(output, "revision"),
		}),
	},
	"gadgets.installWorkDefaults": {
		action: "os.work_defaults.installed",
		resourceType: "os_workspace",
		resourceId: ({ output }) => optionalString(output.workspaceId),
	},
	"gadgets.installOutputEditor": {
		action: "os.output_editor.installed",
		resourceType: "os_gadget",
		resourceId: outputGadgetId,
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			outputId: input.outputId,
			kind: input.kind,
			upgradeFromRevisionId: input.upgradeFromRevisionId,
		}),
	},
	"gadgets.installDocument": {
		action: "os.doc_app.installed",
		resourceType: "os_gadget",
		resourceId: outputGadgetId,
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			outputId: input.outputId,
		}),
	},
	"gadgets.create": {
		action: "os.gadget.created",
		resourceType: "os_gadget",
		resourceId: outputGadgetId,
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			name: fields(output.gadget).name,
		}),
	},
	"gadgets.revise": {
		action: "os.gadget.revised",
		resourceType: "os_gadget",
		resourceId: outputGadgetId,
		metadata: ({ output }) => ({
			revision: revisionNumber(output),
			revisionId: nestedId(output, "revision"),
		}),
	},
	"gadgets.archive": {
		action: "os.gadget.archived",
		resourceType: "os_gadget",
		resourceId: outputGadgetId,
	},
	"gadgets.restore": {
		action: "os.gadget.restored",
		resourceType: "os_gadget",
		resourceId: outputGadgetId,
	},
	"gadgets.rename": {
		action: "os.gadget.renamed",
		resourceType: "os_gadget",
		resourceId: outputGadgetId,
		metadata: ({ output }) => ({ name: fields(output.gadget).name }),
	},
	"gadgets.delete": {
		action: "os.gadget.deleted",
		resourceType: "os_gadget",
		// `{ deleted: true }` carries no id: the deleted resource is the input's.
		resourceId: inputGadgetId,
		metadata: ({ input }) => ({ workspaceId: input.workspaceId }),
	},
	"gadgets.run": {
		action: "os.gadget_execution.requested",
		resourceType: EXECUTION_RESOURCE,
		resourceId: executionGadgetId,
		metadata: gadgetExecutionMetadata,
	},
	"executions.copyOutput": {
		action: "os.gadget_execution.output_copied",
		resourceType: EXECUTION_RESOURCE,
		resourceId: inputGadgetId,
		metadata: executionCopyMetadata,
	},
	"executions.archiveDetachedOutputs": {
		action: "os.gadget_execution.detached_outputs_archived",
		resourceType: EXECUTION_RESOURCE,
		resourceId: ({ input }) => optionalString(input.workItemId),
		metadata: executionArchiveMetadata,
	},
	"executions.export": {
		action: "os.gadget_execution.exported",
		resourceType: EXECUTION_RESOURCE,
		resourceId: inputGadgetId,
		metadata: executionExportMetadata,
	},
	"outputs.previewEditableCopies": {
		action: "os.output.editable_copies_previewed",
		resourceType: "os_workspace",
		resourceId: ({ input }) => optionalString(input.workspaceId),
		metadata: ({ output }) => ({ batchId: output.batchId }),
	},
	"outputs.makeEditableCopies": {
		action: "os.output.created",
		resourceType: "os_output",
		resourceId: ({ output }) => editableCopyIds(output),
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			batchId: input.batchId,
		}),
	},
	"outputs.undoEditableCopies": {
		action: "os.output.archived",
		resourceType: "os_output",
		resourceId: ({ output }) => editableCopyIds(output),
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			batchId: input.batchId,
		}),
	},
	"outputs.create": {
		action: "os.output.created",
		resourceType: "os_output",
		resourceId: outputRecordId,
		metadata: ({ output }) => ({
			workspaceId: fields(output.output).workspaceId,
			kind: fields(output.output).kind,
			title: fields(output.output).title,
		}),
	},
	"outputs.rename": {
		action: "os.output.renamed",
		resourceType: "os_output",
		resourceId: outputRecordId,
		metadata: ({ output }) => ({ title: fields(output.output).title }),
	},
	"outputs.nameRevision": {
		action: "os.output.version_named",
		resourceType: "os_output",
		resourceId: ({ input }) => optionalString(input.outputId),
		metadata: ({ output }) => ({
			revision: output.revision,
			name: output.name,
		}),
	},
	"outputs.move": {
		action: "os.output.moved",
		resourceType: "os_output",
		resourceId: outputMutationIds,
		metadata: ({ output }, id) => {
			const move = Array.isArray(output.applied)
				? fields(
						output.applied.find(
							(entry) => fields(fields(entry).output).id === id,
						),
					)
				: output;
			return {
				title: fields(move.output).title,
				workspaceId: fields(move.output).workspaceId,
				previousWorkspaceId: move.previousWorkspaceId ?? null,
			};
		},
	},
	"outputs.previewSheetYearCopy": {
		action: "os.output.year_copy_previewed",
		resourceType: "os_output",
		resourceId: ({ input }) => optionalString(input.outputId),
	},
	"outputs.duplicate": {
		action: "os.output.duplicated",
		resourceType: "os_output",
		resourceId: outputRecordId,
		metadata: ({ input, output }) => ({
			sourceOutputId: input.outputId,
			workspaceId: fields(output.output).workspaceId,
			kind: fields(output.output).kind,
			title: fields(output.output).title,
		}),
	},
	"outputs.revise": {
		action: "os.output.revised",
		resourceType: "os_output",
		resourceId: outputRecordId,
		metadata: ({ output }) => ({ revision: revisionNumber(output) }),
	},
	"outputs.patch": {
		action: "os.output.patched",
		resourceType: "os_output",
		resourceId: outputPatchTarget,
		metadata: outputPatchMetadata,
	},
	"outputs.patchDocument": {
		action: "os.output.document_patched",
		resourceType: "os_output",
		resourceId: outputRecordId,
		metadata: outputPatchOpsMetadata,
	},
	"outputs.addComment": {
		action: "os.output.commented",
		resourceType: "os_output",
		resourceId: ({ input }) => optionalString(input.outputId),
		metadata: ({ output }) => ({
			threadId: output.threadId,
			commentId: output.commentId,
		}),
	},
	"outputs.resolveComment": {
		action: "os.output.comment_resolved",
		resourceType: "os_output",
		resourceId: ({ input }) => optionalString(input.outputId),
		metadata: ({ input }) => ({
			threadId: input.threadId,
			resolved: input.resolved,
		}),
	},
	"outputs.deleteComment": {
		action: "os.output.comment_deleted",
		resourceType: "os_output",
		resourceId: ({ input }) => optionalString(input.outputId),
		metadata: ({ input }) => ({ commentId: input.commentId }),
	},
	"outputs.patchSlides": {
		action: "os.output.slides_patched",
		resourceType: "os_output",
		resourceId: outputRecordId,
		metadata: outputPatchOpsMetadata,
	},

	"outputs.setSheetRange": {
		action: "os.output.sheet_range_written",
		resourceType: "os_output",
		resourceId: outputRecordId,
		metadata: ({ output }) => ({ revision: revisionNumber(output) }),
	},
	"outputs.archive": {
		action: "os.output.archived",
		resourceType: "os_output",
		resourceId: outputMutationIds,
		metadata: outputMutationTitle,
	},
	"outputs.restore": {
		action: "os.output.restored",
		resourceType: "os_output",
		resourceId: outputMutationIds,
		metadata: outputMutationTitle,
	},
	"outputs.delete": {
		action: "os.output.deleted",
		resourceType: "os_output",
		resourceId: ({ input }) => optionalString(input.outputId),
		metadata: ({ output }) => ({ title: output.title }),
	},
	"outputs.pin": {
		action: "os.output.pinned",
		resourceType: "os_output",
		resourceId: outputRecordId,
		metadata: ({ input }) => ({ pinned: input.pinned === true }),
	},
	"outputs.setFolder": {
		action: "os.output.folder_set",
		resourceType: "os_output",
		resourceId: outputMutationIds,
		metadata: ({ input }) => ({ folderPath: input.folderPath ?? null }),
	},
	"outputs.renameFolder": {
		action: "os.output.folder_renamed",
		resourceType: "os_output",
		resourceId: ({ input }) => optionalString(input.from),
		metadata: ({ input, output }) => ({
			from: input.from,
			to: input.to,
			moved:
				output && typeof output === "object" && "moved" in output
					? output.moved
					: 0,
		}),
	},
	"outputs.deleteFolder": {
		action: "os.output.folder_deleted",
		resourceType: "os_output",
		resourceId: ({ input }) => optionalString(input.path),
		metadata: ({ input, output }) => ({
			path: input.path,
			moved:
				output && typeof output === "object" && "moved" in output
					? output.moved
					: 0,
		}),
	},
	"collaboration.create": {
		action: "os.collaboration_proposal.created",
		resourceType: "os_collaboration_proposal",
		resourceId: proposalId,
		metadata: ({ output }) => ({
			workspaceId: fields(output.proposal).workspaceId,
			documentType: fields(output.proposal).documentType,
			documentId: fields(output.proposal).documentId,
		}),
	},
	"collaboration.createBlueprintAppUpdate": {
		action: "os.collaboration_proposal.created",
		resourceType: "os_collaboration_proposal",
		resourceId: createdProposalTarget,
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			documentId: input.gadgetId,
			blueprintRevisionId: input.releaseId,
		}),
	},
	"collaboration.accept": {
		action: "os.collaboration_proposal.accepted",
		resourceType: "os_collaboration_proposal",
		resourceId: proposalId,
		metadata: proposalDecisionMetadata,
	},
	"collaboration.reject": {
		action: "os.collaboration_proposal.rejected",
		resourceType: "os_collaboration_proposal",
		resourceId: proposalId,
		metadata: proposalDecisionMetadata,
	},
	"collaboration.merge": {
		action: "os.collaboration_proposal.merged",
		resourceType: "os_collaboration_proposal",
		resourceId: proposalId,
		metadata: ({ output }) => ({
			revisionId: nestedId(output, "revision"),
			revision: revisionNumber(output),
			documentId: fields(output.proposal).documentId,
		}),
	},
	"blueprints.saveWorkspace": {
		action: "os.blueprint.saved_from_workspace",
		resourceType: "os_blueprint",
		resourceId: outputBlueprintId,
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			revisionId: nestedId(output, "revision"),
		}),
	},
	"blueprints.create": {
		action: "os.blueprint.created",
		resourceType: "os_blueprint",
		resourceId: outputBlueprintId,
		metadata: blueprintNameMetadata,
	},
	"blueprints.revise": {
		action: "os.blueprint.revised",
		resourceType: "os_blueprint",
		resourceId: outputBlueprintId,
		metadata: ({ output }) => ({
			revision: revisionNumber(output),
			revisionId: nestedId(output, "revision"),
		}),
	},
	"blueprints.publish": {
		action: "os.blueprint.published",
		resourceType: "os_blueprint",
		resourceId: outputBlueprintId,
		metadata: ({ output }) => ({ revision: revisionNumber(output) }),
	},
	"blueprints.archive": {
		action: "os.blueprint.archived",
		resourceType: "os_blueprint",
		resourceId: outputBlueprintId,
	},
	"blueprints.restore": {
		action: "os.blueprint.restored",
		resourceType: "os_blueprint",
		resourceId: outputBlueprintId,
	},
	"blueprints.delete": {
		action: "os.blueprint.deleted",
		resourceType: "os_blueprint",
		resourceId: inputBlueprintId,
	},
	"blueprints.setVisibility": {
		action: "os.blueprint.visibility_set",
		resourceType: "os_blueprint",
		resourceId: outputBlueprintId,
		metadata: ({ input }) => ({ visibility: input.visibility }),
	},
	"blueprints.setFeatured": {
		action: "os.blueprint.featured_set",
		resourceType: "os_blueprint",
		resourceId: inputBlueprintId,
		metadata: ({ input }) => ({ featured: input.featured }),
	},
	"blueprints.import": {
		action: "os.blueprint.imported",
		resourceType: "os_blueprint",
		resourceId: outputBlueprintId,
		metadata: blueprintNameMetadata,
	},
	// Two rows: the materialized workspace answers "where did this come from",
	// the source blueprint answers "who instantiated it". Both lookups matter
	// and the reader cannot bridge them from one row.
	"blueprints.apply": {
		action: "os.blueprint.applied",
		resourceType: "os_workspace",
		resourceId: appliedBlueprintWorkspaceId,
		metadata: blueprintApplicationMetadata,
	},
	"blueprints.instantiate": [
		{
			action: "os.blueprint.instantiated",
			resourceType: "os_workspace",
			resourceId: outputWorkspaceId,
			metadata: instantiatedWorkspaceMetadata,
		},
		{
			action: "os.blueprint.instantiated",
			resourceType: "os_blueprint",
			resourceId: outputBlueprintId,
			metadata: instantiatedBlueprintMetadata,
		},
	],
	"blueprints.instantiateFromGallery": [
		{
			action: "os.blueprint.instantiated_from_gallery",
			resourceType: "os_workspace",
			resourceId: outputWorkspaceId,
			metadata: galleryWorkspaceMetadata,
		},
		{
			action: "os.blueprint.instantiated_from_gallery",
			resourceType: "os_blueprint",
			resourceId: outputBlueprintId,
			metadata: galleryBlueprintMetadata,
		},
	],
};
