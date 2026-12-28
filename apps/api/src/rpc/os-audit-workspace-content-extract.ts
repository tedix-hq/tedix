import { fields, nestedId, revisionNumber } from "./os-audit-extract";
import type { OsAuditFrame } from "./os-audit";
import { optionalString } from "@tedix/worker-kit/text";

export const outputGadgetId = ({ output }: OsAuditFrame) =>
	nestedId(output, "gadget");
export const inputGadgetId = ({ input }: OsAuditFrame) =>
	optionalString(input.gadgetId);
export const executionGadgetId = ({ input, output }: OsAuditFrame) =>
	optionalString(input.gadgetId) ??
	optionalString(fields(output.execution).gadgetId);

export const gadgetExecutionMetadata = ({ input, output }: OsAuditFrame) => ({
	workspaceId: input.workspaceId,
	executionId: nestedId(output, "execution"),
	status: fields(output.execution).status,
	policyDecision: fields(output.execution).policyDecision ?? null,
});

export const executionCopyMetadata = ({ input, output }: OsAuditFrame) => ({
	workspaceId: input.workspaceId,
	executionId: input.executionId,
	sha256: output.sha256,
	bytes: output.bytes,
	phase: fields(input.cutover).phase ?? "copy",
});

export const executionArchiveMetadata = ({ input, output }: OsAuditFrame) => ({
	workItemId: input.workItemId,
	attemptId: input.attemptId,
	verifiedExecutionIds: output.verifiedExecutionIds,
});

export const executionExportMetadata = ({ input, output }: OsAuditFrame) => ({
	workspaceId: input.workspaceId,
	executionId: input.executionId,
	exportId: input.exportId,
	fileName: output.fileName,
	sizeBytes: output.sizeBytes,
});

export const outputRecordId = ({ output }: OsAuditFrame) =>
	nestedId(output, "output");

// An editor saves several times a minute while someone types. The first
// save of a burst is recorded; the ones that continue it are not.
export const outputPatchTarget = (frame: OsAuditFrame) =>
	(frame.output as { continuesBurst?: unknown } | null)?.continuesBurst === true
		? []
		: outputRecordId(frame);

export const outputPatchMetadata = ({ input, output }: OsAuditFrame) => ({
	revision: revisionNumber(output),
	operations:
		input.patch &&
		typeof input.patch === "object" &&
		"ops" in input.patch &&
		Array.isArray(input.patch.ops)
			? input.patch.ops.length
			: 0,
});

export const outputPatchOpsMetadata = ({ input, output }: OsAuditFrame) => ({
	revision: revisionNumber(output),
	operations: Array.isArray(input.ops) ? input.ops.length : 0,
});

export const proposalId = ({ output }: OsAuditFrame) =>
	nestedId(output, "proposal");
export const createdProposalTarget = (frame: OsAuditFrame) =>
	frame.output.status === "created" ? proposalId(frame) : [];
export const proposalDecisionMetadata = ({ input }: OsAuditFrame) => ({
	rationale: input.rationale ?? null,
});

export const outputBlueprintId = ({ output }: OsAuditFrame) =>
	nestedId(output, "blueprint");
export const inputBlueprintId = ({ input }: OsAuditFrame) =>
	optionalString(input.blueprintId);
export const blueprintNameMetadata = ({ output }: OsAuditFrame) => ({
	name: fields(output.blueprint).name,
});

export const appliedBlueprintWorkspaceId = ({ output }: OsAuditFrame) =>
	typeof fields(output.receipt).workspaceId === "string"
		? (fields(output.receipt).workspaceId as string)
		: undefined;

export const blueprintApplicationMetadata = ({
	input,
	output,
}: OsAuditFrame) => ({
	blueprintId: input.blueprintId,
	planSha256: fields(output.receipt).planSha256,
	replayed: fields(output.receipt).replayed,
});

export const instantiatedWorkspaceMetadata = ({ output }: OsAuditFrame) => ({
	blueprintId: nestedId(output, "blueprint"),
	revision: revisionNumber(output),
	gadgets: Array.isArray(output.gadgets) ? output.gadgets.length : 0,
});

export const instantiatedBlueprintMetadata = ({ output }: OsAuditFrame) => ({
	workspaceId: nestedId(output, "workspace"),
	revision: revisionNumber(output),
});

export const galleryWorkspaceMetadata = ({ input, output }: OsAuditFrame) => ({
	sourceBlueprintId: input.blueprintId,
	copiedBlueprintId: nestedId(output, "blueprint"),
	gadgets: Array.isArray(output.gadgets) ? output.gadgets.length : 0,
});

export const galleryBlueprintMetadata = ({ input, output }: OsAuditFrame) => ({
	sourceBlueprintId: input.blueprintId,
	workspaceId: nestedId(output, "workspace"),
});
