import { fields, nestedId, revisionNumber, text } from "./os-audit-extract";
import type { OsAuditRegistry } from "./os-audit";

/**
 * Gadget runs and their settlement are keyed on the GADGET id under
 * `os_gadget_execution`, not on the execution id: the reader has no prefix,
 * action or time filter, so keying on the gadget makes one call return that
 * gadget's whole execution-governance history. The execution id travels in
 * metadata.
 */
const EXECUTION_RESOURCE = "os_gadget_execution";

/** Gadget, output, collaboration and blueprint verbs of `OS_WORKSPACES_AUDIT`. */
export const OS_WORKSPACE_CONTENT_AUDIT: OsAuditRegistry = {
	"gadgets.installWorkDefaults": {
		action: "os.work_defaults.installed",
		resourceType: "os_workspace",
		resourceId: ({ output }) => text(output.workspaceId),
	},
	"gadgets.installOutputEditor": {
		action: "os.output_editor.installed",
		resourceType: "os_gadget",
		resourceId: ({ output }) => nestedId(output, "gadget"),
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
		resourceId: ({ output }) => nestedId(output, "gadget"),
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			outputId: input.outputId,
		}),
	},
	"gadgets.create": {
		action: "os.gadget.created",
		resourceType: "os_gadget",
		resourceId: ({ output }) => nestedId(output, "gadget"),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			name: fields(output.gadget).name,
		}),
	},
	"gadgets.revise": {
		action: "os.gadget.revised",
		resourceType: "os_gadget",
		resourceId: ({ output }) => nestedId(output, "gadget"),
		metadata: ({ output }) => ({
			revision: revisionNumber(output),
			revisionId: nestedId(output, "revision"),
		}),
	},
	"gadgets.archive": {
		action: "os.gadget.archived",
		resourceType: "os_gadget",
		resourceId: ({ output }) => nestedId(output, "gadget"),
	},
	"gadgets.restore": {
		action: "os.gadget.restored",
		resourceType: "os_gadget",
		resourceId: ({ output }) => nestedId(output, "gadget"),
	},
	"gadgets.rename": {
		action: "os.gadget.renamed",
		resourceType: "os_gadget",
		resourceId: ({ output }) => nestedId(output, "gadget"),
		metadata: ({ output }) => ({ name: fields(output.gadget).name }),
	},
	"gadgets.delete": {
		action: "os.gadget.deleted",
		resourceType: "os_gadget",
		// `{ deleted: true }` carries no id: the deleted resource is the input's.
		resourceId: ({ input }) => text(input.gadgetId),
		metadata: ({ input }) => ({ workspaceId: input.workspaceId }),
	},
	"gadgets.run": {
		action: "os.gadget_execution.requested",
		resourceType: EXECUTION_RESOURCE,
		resourceId: ({ input, output }) =>
			text(input.gadgetId) ?? text(fields(output.execution).gadgetId),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			executionId: nestedId(output, "execution"),
			status: fields(output.execution).status,
			policyDecision: fields(output.execution).policyDecision ?? null,
		}),
	},
	"executions.copyOutput": {
		action: "os.gadget_execution.output_copied",
		resourceType: EXECUTION_RESOURCE,
		resourceId: ({ input }) => text(input.gadgetId),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			executionId: input.executionId,
			sha256: output.sha256,
			bytes: output.bytes,
			phase: fields(input.cutover).phase ?? "copy",
		}),
	},
	"executions.archiveDetachedOutputs": {
		action: "os.gadget_execution.detached_outputs_archived",
		resourceType: EXECUTION_RESOURCE,
		resourceId: ({ input }) => text(input.workItemId),
		metadata: ({ input, output }) => ({
			workItemId: input.workItemId,
			attemptId: input.attemptId,
			verifiedExecutionIds: output.verifiedExecutionIds,
		}),
	},
	"executions.export": {
		action: "os.gadget_execution.exported",
		resourceType: EXECUTION_RESOURCE,
		resourceId: ({ input }) => text(input.gadgetId),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			executionId: input.executionId,
			exportId: input.exportId,
			fileName: output.fileName,
			sizeBytes: output.sizeBytes,
		}),
	},
	"outputs.create": {
		action: "os.output.created",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
		metadata: ({ output }) => ({
			workspaceId: fields(output.output).workspaceId,
			kind: fields(output.output).kind,
			title: fields(output.output).title,
		}),
	},
	"outputs.rename": {
		action: "os.output.renamed",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
		metadata: ({ output }) => ({ title: fields(output.output).title }),
	},
	"outputs.move": {
		action: "os.output.moved",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
		metadata: ({ output }) => ({
			workspaceId: fields(output.output).workspaceId,
			previousWorkspaceId: output.previousWorkspaceId ?? null,
		}),
	},
	"outputs.duplicate": {
		action: "os.output.duplicated",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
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
		resourceId: ({ output }) => nestedId(output, "output"),
		metadata: ({ output }) => ({ revision: revisionNumber(output) }),
	},
	"outputs.patch": {
		action: "os.output.patched",
		resourceType: "os_output",
		// An editor saves several times a minute while someone types. The first
		// save of a burst is recorded; the ones that continue it are not.
		resourceId: ({ output }) =>
			(output as { continuesBurst?: unknown } | null)?.continuesBurst === true
				? []
				: nestedId(output, "output"),
		metadata: ({ input, output }) => ({
			revision: revisionNumber(output),
			operations:
				input.patch &&
				typeof input.patch === "object" &&
				"ops" in input.patch &&
				Array.isArray(input.patch.ops)
					? input.patch.ops.length
					: 0,
		}),
	},
	"outputs.patchDocument": {
		action: "os.output.document_patched",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
		metadata: ({ input, output }) => ({
			revision: revisionNumber(output),
			operations: Array.isArray(input.ops) ? input.ops.length : 0,
		}),
	},
	"outputs.patchSlides": {
		action: "os.output.slides_patched",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
		metadata: ({ input, output }) => ({
			revision: revisionNumber(output),
			operations: Array.isArray(input.ops) ? input.ops.length : 0,
		}),
	},

	"outputs.setSheetRange": {
		action: "os.output.sheet_range_written",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
		metadata: ({ output }) => ({ revision: revisionNumber(output) }),
	},
	"outputs.archive": {
		action: "os.output.archived",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
	},
	"outputs.restore": {
		action: "os.output.restored",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
	},
	"outputs.delete": {
		action: "os.output.deleted",
		resourceType: "os_output",
		resourceId: ({ input }) => text(input.outputId),
	},
	"outputs.pin": {
		action: "os.output.pinned",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
		metadata: ({ input }) => ({ pinned: input.pinned === true }),
	},
	"outputs.setFolder": {
		action: "os.output.folder_set",
		resourceType: "os_output",
		resourceId: ({ output }) => nestedId(output, "output"),
		metadata: ({ input }) => ({ folderPath: input.folderPath ?? null }),
	},
	"outputs.renameFolder": {
		action: "os.output.folder_renamed",
		resourceType: "os_output",
		resourceId: ({ input }) => text(input.from),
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
		resourceId: ({ input }) => text(input.path),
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
		resourceId: ({ output }) => nestedId(output, "proposal"),
		metadata: ({ output }) => ({
			workspaceId: fields(output.proposal).workspaceId,
			documentType: fields(output.proposal).documentType,
			documentId: fields(output.proposal).documentId,
		}),
	},
	"collaboration.createBlueprintAppUpdate": {
		action: "os.collaboration_proposal.created",
		resourceType: "os_collaboration_proposal",
		resourceId: ({ output }) =>
			output.status === "created" ? nestedId(output, "proposal") : [],
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			documentId: input.gadgetId,
			blueprintRevisionId: input.releaseId,
		}),
	},
	"collaboration.accept": {
		action: "os.collaboration_proposal.accepted",
		resourceType: "os_collaboration_proposal",
		resourceId: ({ output }) => nestedId(output, "proposal"),
		metadata: ({ input }) => ({ rationale: input.rationale ?? null }),
	},
	"collaboration.reject": {
		action: "os.collaboration_proposal.rejected",
		resourceType: "os_collaboration_proposal",
		resourceId: ({ output }) => nestedId(output, "proposal"),
		metadata: ({ input }) => ({ rationale: input.rationale ?? null }),
	},
	"collaboration.merge": {
		action: "os.collaboration_proposal.merged",
		resourceType: "os_collaboration_proposal",
		resourceId: ({ output }) => nestedId(output, "proposal"),
		metadata: ({ output }) => ({
			revisionId: nestedId(output, "revision"),
			revision: revisionNumber(output),
			documentId: fields(output.proposal).documentId,
		}),
	},
	"blueprints.saveWorkspace": {
		action: "os.blueprint.saved_from_workspace",
		resourceType: "os_blueprint",
		resourceId: ({ output }) => nestedId(output, "blueprint"),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			revisionId: nestedId(output, "revision"),
		}),
	},
	"blueprints.create": {
		action: "os.blueprint.created",
		resourceType: "os_blueprint",
		resourceId: ({ output }) => nestedId(output, "blueprint"),
		metadata: ({ output }) => ({ name: fields(output.blueprint).name }),
	},
	"blueprints.revise": {
		action: "os.blueprint.revised",
		resourceType: "os_blueprint",
		resourceId: ({ output }) => nestedId(output, "blueprint"),
		metadata: ({ output }) => ({
			revision: revisionNumber(output),
			revisionId: nestedId(output, "revision"),
		}),
	},
	"blueprints.publish": {
		action: "os.blueprint.published",
		resourceType: "os_blueprint",
		resourceId: ({ output }) => nestedId(output, "blueprint"),
		metadata: ({ output }) => ({ revision: revisionNumber(output) }),
	},
	"blueprints.archive": {
		action: "os.blueprint.archived",
		resourceType: "os_blueprint",
		resourceId: ({ output }) => nestedId(output, "blueprint"),
	},
	"blueprints.restore": {
		action: "os.blueprint.restored",
		resourceType: "os_blueprint",
		resourceId: ({ output }) => nestedId(output, "blueprint"),
	},
	"blueprints.delete": {
		action: "os.blueprint.deleted",
		resourceType: "os_blueprint",
		resourceId: ({ input }) => text(input.blueprintId),
	},
	"blueprints.setVisibility": {
		action: "os.blueprint.visibility_set",
		resourceType: "os_blueprint",
		resourceId: ({ output }) => nestedId(output, "blueprint"),
		metadata: ({ input }) => ({ visibility: input.visibility }),
	},
	"blueprints.setFeatured": {
		action: "os.blueprint.featured_set",
		resourceType: "os_blueprint",
		resourceId: ({ input }) => text(input.blueprintId),
		metadata: ({ input }) => ({ featured: input.featured }),
	},
	"blueprints.import": {
		action: "os.blueprint.imported",
		resourceType: "os_blueprint",
		resourceId: ({ output }) => nestedId(output, "blueprint"),
		metadata: ({ output }) => ({ name: fields(output.blueprint).name }),
	},
	// Two rows: the materialized workspace answers "where did this come from",
	// the source blueprint answers "who instantiated it". Both lookups matter
	// and the reader cannot bridge them from one row.
	"blueprints.apply": {
		action: "os.blueprint.applied",
		resourceType: "os_workspace",
		resourceId: ({ output }) =>
			typeof fields(output.receipt).workspaceId === "string"
				? (fields(output.receipt).workspaceId as string)
				: undefined,
		metadata: ({ input, output }) => ({
			blueprintId: input.blueprintId,
			planSha256: fields(output.receipt).planSha256,
			replayed: fields(output.receipt).replayed,
		}),
	},
	"blueprints.instantiate": [
		{
			action: "os.blueprint.instantiated",
			resourceType: "os_workspace",
			resourceId: ({ output }) => nestedId(output, "workspace"),
			metadata: ({ output }) => ({
				blueprintId: nestedId(output, "blueprint"),
				revision: revisionNumber(output),
				gadgets: Array.isArray(output.gadgets) ? output.gadgets.length : 0,
			}),
		},
		{
			action: "os.blueprint.instantiated",
			resourceType: "os_blueprint",
			resourceId: ({ output }) => nestedId(output, "blueprint"),
			metadata: ({ output }) => ({
				workspaceId: nestedId(output, "workspace"),
				revision: revisionNumber(output),
			}),
		},
	],
	"blueprints.instantiateFromGallery": [
		{
			action: "os.blueprint.instantiated_from_gallery",
			resourceType: "os_workspace",
			resourceId: ({ output }) => nestedId(output, "workspace"),
			metadata: ({ input, output }) => ({
				sourceBlueprintId: input.blueprintId,
				copiedBlueprintId: nestedId(output, "blueprint"),
				gadgets: Array.isArray(output.gadgets) ? output.gadgets.length : 0,
			}),
		},
		{
			action: "os.blueprint.instantiated_from_gallery",
			resourceType: "os_blueprint",
			resourceId: ({ output }) => nestedId(output, "blueprint"),
			metadata: ({ input, output }) => ({
				sourceBlueprintId: input.blueprintId,
				workspaceId: nestedId(output, "workspace"),
			}),
		},
	],
};
