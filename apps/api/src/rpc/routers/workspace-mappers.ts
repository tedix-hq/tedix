import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import {
	type OsBlueprintPreflight,
	parseStoredOsBlueprintDefinition,
	OsBlueprintPreflightSchema,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import {
	type OsWorkspaceBlueprintDecision,
	type OsWorkspaceRollbackReference,
	OsWorkspaceBlueprintDecisionSchema,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import type { OsBlueprintRevision } from "@tedix/api-contract/schemas/os-blueprints";
import {
	type OsCollaborationProposal,
	OsCollaborationProposalSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import {
	type OsGadget,
	type OsGadgetExecution,
	type OsGadgetRevision,
	OsGadgetExecutionPolicyDecisionSchema,
	OsGadgetManifestSchema,
} from "@tedix/api-contract/schemas/os-gadgets";
import { type OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { withoutRunFigures } from "@tedix/api-contract/utils/run-billing-figures";
import { parseOsWorkspaceSummaryPayload } from "@tedix/db/queries/os-workspaces/summaries";
import type {
	OsBlueprintRevisionRow,
	OsBlueprintRow,
} from "@tedix/db/schema/os-blueprints";
import type { OsCollaborationProposalRow } from "@tedix/db/schema/os-collaboration-proposals";
import type { OsGadgetExecutionRow } from "@tedix/db/schema/os-gadget-executions";
import type {
	OsGadgetRevisionRow,
	OsGadgetRow,
} from "@tedix/db/schema/os-gadgets";
import type {
	OsWorkspaceRow,
	OsWorkspaceSummaryRow,
} from "@tedix/db/schema/os-workspaces";
import { parseBlueprintLineage } from "../../services/os-blueprint-portability";
import { callerReceivesBillingFigures } from "../orpc-authorization";
import type { BaseContext } from "../orpc";
import { osWorkspaceDisplayName } from "@tedix/db/queries/os-workspaces/display-name";

/**
 * Re-read the instantiation preflight from its JSON column. A row written by an
 * older deploy has no envelope, and a row that fails to parse is reported as
 * absent rather than reconstructed: this is audit evidence, so a partial or
 * invented shape would be worse than a null.
 */
export function parseInstantiationPreflight(
	value: string | null,
): OsBlueprintPreflight | null {
	if (!value) return null;
	try {
		const parsed = OsBlueprintPreflightSchema.safeParse(JSON.parse(value));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/**
 * Re-read the recorded upgrade review. Same rule as the preflight envelope: a
 * record that no longer parses is reported as absent, never reconstructed — a
 * half-read decision would claim a review that cannot be evidenced.
 */
function parseBlueprintDecision(
	value: string | null,
): OsWorkspaceBlueprintDecision | null {
	if (!value) return null;
	try {
		const parsed = OsWorkspaceBlueprintDecisionSchema.safeParse(
			JSON.parse(value),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/**
 * The revision an applied upgrade would return to. Both the id and its counter
 * must be present — a reference that cannot name the revision NUMBER is not a
 * rollback reference, so a half-written pair reports null.
 */
function mapRollbackReference(
	row: OsWorkspaceRow,
): OsWorkspaceRollbackReference | null {
	if (
		!row.previousBlueprintRevisionId ||
		row.previousBlueprintRevisionNumber === null
	) {
		return null;
	}
	return {
		revisionId: row.previousBlueprintRevisionId,
		revision: row.previousBlueprintRevisionNumber,
		preflight: parseInstantiationPreflight(row.previousInstantiationPreflight),
	};
}

export function mapWorkspace(
	row: OsWorkspaceRow,
	summary?: OsWorkspaceSummaryRow | null,
): OsWorkspace {
	return {
		id: row.id,
		organizationId: row.organizationId,
		name: osWorkspaceDisplayName(row.name),
		description: row.description,
		status: row.status,
		sourceBlueprintId: row.sourceBlueprintId,
		sourceBlueprintRevisionId: row.sourceBlueprintRevisionId,
		sourceBlueprintRevisionNumber: row.sourceBlueprintRevisionNumber,
		instantiationPreflight: parseInstantiationPreflight(
			row.instantiationPreflight,
		),
		rollbackReference: mapRollbackReference(row),
		blueprintDecision: parseBlueprintDecision(row.blueprintDecision),
		createdByKind: row.createdByKind,
		createdById: row.createdById,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		visibility: row.visibility,
		ownerUserId: row.ownerUserId,
		iconUrl: row.iconUrl,
		defaultTediId: row.defaultTediId,
		machineAccess: row.machineAccess,
		highestApprovalMode: row.highestApprovalMode,
		summary: summary ? mapWorkspaceSummary(summary) : null,
	};
}

function mapWorkspaceSummary(row: OsWorkspaceSummaryRow) {
	const payload = parseOsWorkspaceSummaryPayload(row);
	return {
		revision: row.revision,
		usage: payload.usage,
		runStatus: payload.runStatus,
		workLinks: payload.workLinks,
		publishedAt: row.publishedAt,
		appliedAt: row.appliedAt,
	};
}

export function mapGadget(row: OsGadgetRow): OsGadget {
	return {
		id: row.id,
		organizationId: row.organizationId,
		workspaceId: row.workspaceId,
		name: row.name,
		description: row.description,
		status: row.status,
		currentRevisionId: row.currentRevisionId,
		sourceBlueprintRevisionId: row.sourceBlueprintRevisionId,
		createdByKind: row.createdByKind,
		createdById: row.createdById,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

export function mapGadgetRevision(row: OsGadgetRevisionRow): OsGadgetRevision {
	return {
		id: row.id,
		organizationId: row.organizationId,
		gadgetId: row.gadgetId,
		revision: row.revision,
		manifest: OsGadgetManifestSchema.parse(JSON.parse(row.manifest)),
		sourceArtifactRef: row.sourceArtifactRef,
		createdByKind: row.createdByKind,
		createdById: row.createdById,
		createdAt: row.createdAt,
	};
}

export function parseJsonColumn(
	value: string | null,
): OsGadgetExecution["input"] {
	return value === null ? null : JSON.parse(value);
}

export function mapGadgetExecution(
	context: BaseContext,
	row: OsGadgetExecutionRow,
): OsGadgetExecution {
	const output = parseJsonColumn(row.output);
	return {
		id: row.id,
		organizationId: row.organizationId,
		workspaceId: row.workspaceId,
		gadgetId: row.gadgetId,
		revisionId: row.revisionId,
		revision: row.revision,
		status: row.status,
		grantedCapabilities: JSON.parse(row.grantedCapabilities),
		policyDecision: OsGadgetExecutionPolicyDecisionSchema.parse(
			JSON.parse(row.policyDecision),
		),
		input: parseJsonColumn(row.input),
		output:
			row.runId && !callerReceivesBillingFigures(context)
				? withoutRunFigures(output)
				: output,
		error: row.error,
		costs: parseJsonColumn(row.costs),
		evidenceRefs:
			row.evidenceRefs === null ? null : JSON.parse(row.evidenceRefs),
		lineage: {
			runId: row.runId,
			workflowInstanceId: row.workflowInstanceId,
			tediId: row.tediId,
			workItemId: row.workItemId,
			traceBundleId: row.traceBundleId,
			billingReservationId: row.billingReservationId,
			approvalRequestId: row.approvalRequestId,
			runtimeEnvironment: row.runtimeEnvironment,
			agentSessionId: row.agentSessionId,
			executionEpoch: row.executionEpoch,
		},
		createdByKind: row.createdByKind,
		createdById: row.createdById,
		createdAt: row.createdAt,
		completedAt: row.completedAt,
	};
}

export function mapCollaborationProposal(
	row: OsCollaborationProposalRow,
): OsCollaborationProposal {
	return OsCollaborationProposalSchema.parse({
		...row,
		content: JSON.parse(row.content),
		decisionEvidenceRefs: JSON.parse(row.decisionEvidenceRefs),
		mergeEvidenceRefs: JSON.parse(row.mergeEvidenceRefs),
	});
}

export function mapBlueprint(row: OsBlueprintRow): OsBlueprintWithVisibility {
	return {
		id: row.id,
		organizationId: row.organizationId,
		name: row.name,
		description: row.description,
		status: row.status,
		visibility: row.visibility,
		currentRevisionId: row.currentRevisionId,
		lineage: parseBlueprintLineage(row.lineage),
		createdByKind: row.createdByKind,
		createdById: row.createdById,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

export function mapBlueprintRevision(
	row: OsBlueprintRevisionRow,
): OsBlueprintRevision {
	return {
		id: row.id,
		organizationId: row.organizationId,
		blueprintId: row.blueprintId,
		revision: row.revision,
		definition: parseStoredOsBlueprintDefinition(row.definition),
		createdByKind: row.createdByKind,
		createdById: row.createdById,
		createdAt: row.createdAt,
		publishedAt: row.publishedAt,
	};
}
