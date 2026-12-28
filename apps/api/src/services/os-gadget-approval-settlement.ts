import { validatePersonalRunSources } from "./personal-resource-delegation-run";
import type { BaseContext } from "../rpc/orpc";
import {
	type OsDerivedResourceAccess,
	OsDerivedAccessEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import type { DbClient } from "@tedix/db/client";
import {
	claimApprovedOsGadgetExecution,
	failClaimedOsGadgetExecution,
	recordOsGadgetDispatch,
	settleAwaitingApprovalOsGadgetExecution,
} from "@tedix/db/queries/os-workspaces/execution-dispatch";
import { getOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getTediById } from "@tedix/db/queries/tedi-reads";

import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import type { OsGadgetExecutionRow } from "@tedix/db/schema/os-gadget-executions";
import {
	dispatchGovernedGadgetExecution,
	dispatchedReceiptStatus,
	type GadgetDispatchContext,
} from "./os-gadget-execution-dispatch";
import {
	authorizeGadgetInference,
	gadgetPreflightSubject,
	resolveGadgetExecutable,
} from "./os-gadget-execution-preflight";
import { resolveWorkItemExecutionPreflight } from "./work-item-execution-preflight";

const GADGET_APPROVAL_ACTION = "os_gadget_execution";

interface GadgetApprovalSettlementContext extends GadgetDispatchContext {
	db: DbClient;
}

export interface GadgetApprovalSettlementResult {
	handled: boolean;
	execution: OsGadgetExecutionRow | null;
	dispatched: boolean;
}

function approvalPayload(
	approval: TediApprovalRequest,
): { executionId: string } | null {
	if (approval.actionType !== GADGET_APPROVAL_ACTION) return null;
	const payload = approval.payload;
	const executionId = payload.executionId;
	return typeof executionId === "string" ? { executionId } : null;
}

async function terminalizeAwaiting(
	context: GadgetApprovalSettlementContext,
	execution: OsGadgetExecutionRow,
	params: {
		status: "denied" | "canceled";
		reason: string;
		decisions?: unknown[];
	},
): Promise<OsGadgetExecutionRow> {
	if (
		execution.status === "queued" &&
		execution.runId === execution.id &&
		execution.workflowInstanceId === null
	) {
		return (
			(await failClaimedOsGadgetExecution(coreQueryDb(context.env), {
				organizationId: execution.organizationId,
				executionId: execution.id,
				runId: execution.id,
				error: params.reason,
			})) ?? execution
		);
	}
	const settled = await settleAwaitingApprovalOsGadgetExecution(
		coreQueryDb(context.env),
		{
			organizationId: execution.organizationId,
			executionId: execution.id,
			status: params.status,
			error: params.reason,
			policyDecision: JSON.stringify({
				requestFingerprint: JSON.parse(execution.policyDecision)
					.requestFingerprint,
				allowed: false,
				reasons: [params.reason],
				...(params.decisions ? { decisions: params.decisions } : {}),
			}),
		},
	);
	return settled ?? execution;
}

/**
 * Settle a resolved Gadget approval onto its exact parked receipt. The D1
 * receipt is claimed before the external runtime call; retries use the same
 * run id, billing idempotency key, and runtime idempotency key.
 */
export async function settleOsGadgetApproval(
	context: GadgetApprovalSettlementContext,
	approval: TediApprovalRequest,
): Promise<GadgetApprovalSettlementResult> {
	const payload = approvalPayload(approval);
	if (!payload) {
		return { handled: false, execution: null, dispatched: false };
	}
	const db = coreQueryDb(context.env);
	let execution = await getOsGadgetExecution(db, {
		organizationId: approval.orgId,
		executionId: payload.executionId,
	});
	if (!execution || execution.approvalRequestId !== approval.id) {
		throw new Error(
			`Gadget approval ${approval.id} is not linked to execution ${payload.executionId}`,
		);
	}
	if (approval.status === "pending") {
		return { handled: true, execution, dispatched: false };
	}
	if (approval.status !== "approved") {
		const status = approval.status === "rejected" ? "denied" : "canceled";
		const reason = `approval_${approval.status}: ${approval.resolution ?? "no reviewer note"}`;
		execution = await terminalizeAwaiting(context, execution, {
			status,
			reason,
		});
		return { handled: true, execution, dispatched: false };
	}

	if (
		execution.status !== "awaiting_approval" &&
		!(
			execution.status === "queued" &&
			execution.runId === execution.id &&
			execution.workflowInstanceId === null
		)
	) {
		return { handled: true, execution, dispatched: false };
	}
	if (!execution.tediId) {
		execution = await terminalizeAwaiting(context, execution, {
			status: "denied",
			reason: "approved receipt has no executing tedi",
		});
		return { handled: true, execution, dispatched: false };
	}
	const tediId = execution.tediId;

	const revision = execution.revisionId
		? await getOsGadgetRevision(db, {
				organizationId: execution.organizationId,
				revisionId: execution.revisionId,
			})
		: undefined;
	if (!revision) {
		execution = await terminalizeAwaiting(context, execution, {
			status: "denied",
			reason: "approved receipt's pinned revision is no longer readable",
		});
		return { handled: true, execution, dispatched: false };
	}
	const manifest = OsGadgetManifestSchema.parse(JSON.parse(revision.manifest));
	const executable = await resolveGadgetExecutable(
		context,
		execution.organizationId,
		manifest,
	);
	if (typeof executable === "string") {
		execution = await terminalizeAwaiting(context, execution, {
			status: "denied",
			reason: executable,
		});
		return { handled: true, execution, dispatched: false };
	}
	const [workspace, gadget, resources] = await Promise.all([
		getOsWorkspace(db, {
			organizationId: execution.organizationId,
			workspaceId: execution.workspaceId,
		}),
		getOsGadget(db, {
			organizationId: execution.organizationId,
			gadgetId: execution.gadgetId,
		}),
		listOsWorkspaceResources(db, {
			organizationId: execution.organizationId,
			workspaceId: execution.workspaceId,
			status: "active",
			slots: (manifest.resourceGrants ?? []).map((grant) => grant.slot),
		}),
	]);
	if (!workspace || !gadget) {
		execution = await terminalizeAwaiting(context, execution, {
			status: "denied",
			reason: "approved receipt's workspace or app is no longer readable",
		});
		return { handled: true, execution, dispatched: false };
	}
	const bySlot = new Map(
		resources.map((resource) => [resource.slot, resource]),
	);
	const grantedResources: Array<
		OsDerivedResourceAccess & { slot: string; name: string }
	> = [];
	const receiptEnvelope = OsDerivedAccessEnvelopeSchema.safeParse(
		execution.resourceAccessEnvelope
			? JSON.parse(execution.resourceAccessEnvelope)
			: { version: 1, sources: [] },
	);
	for (const grant of manifest.resourceGrants ?? []) {
		const resource = bySlot.get(grant.slot);
		if (!resource) {
			execution = await terminalizeAwaiting(context, execution, {
				status: "denied",
				reason: `resource slot ${grant.slot} has no active selection`,
			});
			return { handled: true, execution, dispatched: false };
		}
		if (resource.connectionScope === "user") {
			try {
				const source = receiptEnvelope.success
					? receiptEnvelope.data.sources.find(
							(source) =>
								source.workspaceResourceId === resource.id &&
								source.connectionScope === "user",
						)
					: undefined;
				if (
					!source ||
					source.providerId !== resource.providerId ||
					source.providerResourceId !== resource.providerResourceId ||
					grant.operations.some(
						(operation) => !source.operations.includes(operation),
					)
				)
					throw new Error(
						"Original personal consent no longer matches this resource grant",
					);
				const trusted = {
					db: context.db,
					env: context.env,
					organizationId: execution.organizationId,
					authType: "service-binding",
					headers: new Headers(),
				} as BaseContext;
				await validatePersonalRunSources(trusted, {
					tediId,
					skillId: executable.skill.id,
					resourceAccessEnvelope: { version: 1, sources: [source] },
				});
				grantedResources.push({
					...source,
					slot: grant.slot,
					name: resource.name,
					operations: grant.operations,
				});
			} catch {
				execution = await terminalizeAwaiting(context, execution, {
					status: "denied",
					reason:
						"Original personal resource consent is revoked, changed, or unavailable",
				});
				return { handled: true, execution, dispatched: false };
			}
			continue;
		}
		grantedResources.push({
			workspaceResourceId: resource.id,
			workspaceId: resource.workspaceId,
			slot: grant.slot,
			providerId: resource.providerId,
			connectionScope: "tenant",
			requiredScopes: JSON.parse(resource.requiredScopes) as string[],
			resourceType: resource.resourceType,
			providerResourceId: resource.providerResourceId,
			name: resource.name,
			operations: grant.operations,
		});
	}

	const requested = JSON.parse(execution.grantedCapabilities) as string[];
	const preflight = await resolveWorkItemExecutionPreflight({
		db: context.db,
		env: context.env,
		workItem: gadgetPreflightSubject({
			subjectId: execution.workItemId ?? execution.id,
			orgId: execution.organizationId,
			tediId,
			requestedCapabilities: requested,
		}),
	});
	if (preflight.status === "blocked" || preflight.status === "not_configured") {
		const reason =
			preflight.blockingReasons[0] ??
			"policy recheck blocked the approved dispatch";
		execution = await terminalizeAwaiting(context, execution, {
			status: "denied",
			reason,
			decisions: preflight.decisions,
		});
		return { handled: true, execution, dispatched: false };
	}

	const tedi = await getTediById(context.db, tediId);
	if (!tedi || tedi.organizationId !== execution.organizationId) {
		execution = await terminalizeAwaiting(context, execution, {
			status: "denied",
			reason: "the approved tedi no longer exists in this organization",
		});
		return { handled: true, execution, dispatched: false };
	}
	const budget = await authorizeGadgetInference(context, {
		orgId: execution.organizationId,
		tediId,
		runtimeProfileId:
			preflight.runtimeProfile?.id ?? tedi.runtimeProfileId ?? null,
		executionId: execution.id,
		idempotencyKey: `gadget-inference:${execution.id}:approval:${approval.id}`,
	});
	if (!budget.allowed) {
		execution = await terminalizeAwaiting(context, execution, {
			status: "denied",
			reason: `billing_denied: ${budget.code}`,
			decisions: preflight.decisions,
		});
		return { handled: true, execution, dispatched: false };
	}

	if (execution.status === "awaiting_approval") {
		const claimed = await claimApprovedOsGadgetExecution(db, {
			organizationId: execution.organizationId,
			executionId: execution.id,
			runId: execution.id,
			billingReservationId: budget.reservationId,
			policyDecision: JSON.stringify({
				requestFingerprint: JSON.parse(execution.policyDecision)
					.requestFingerprint,
				allowed: true,
				reasons: [],
				decisions: preflight.decisions,
			}),
			resourceAccessEnvelope: JSON.stringify({
				version: 1,
				sources: grantedResources.map(
					({ slot: _slot, name: _name, ...source }) => source,
				),
			}),
		});
		if (!claimed) {
			execution =
				(await getOsGadgetExecution(db, {
					organizationId: approval.orgId,
					executionId: payload.executionId,
				})) ?? execution;
			if (
				execution.workflowInstanceId !== null ||
				execution.runId !== execution.id
			) {
				return { handled: true, execution, dispatched: false };
			}
		} else {
			execution = claimed;
		}
	}

	const dispatched = await dispatchGovernedGadgetExecution(context, {
		executionId: execution.id,
		orgId: execution.organizationId,
		tediId,
		workItemId: execution.workItemId,
		executable,
		input:
			execution.input === null
				? null
				: (JSON.parse(execution.input) as JsonValue),
		idempotencyKey: `gadget-approval:${approval.id}:${execution.id}`,
		approval,
		resourceAccessEnvelope: {
			version: 1,
			sources: grantedResources.map(
				({ slot: _slot, name: _name, ...source }) => source,
			),
		},
		contextEnvelope: {
			version: 1,
			organizationId: execution.organizationId,
			workspace: { id: workspace.id, name: workspace.name },
			gadget: {
				id: gadget.id,
				name: gadget.name,
				revisionId: revision.id,
				revision: revision.revision,
			},
			resources: grantedResources.map(
				({
					slot,
					providerId,
					resourceType,
					providerResourceId,
					name,
					operations,
				}) => ({
					slot,
					providerId,
					resourceType,
					providerResourceId,
					name,
					operations,
				}),
			),
		},
	});
	const recorded = await recordOsGadgetDispatch(db, {
		organizationId: execution.organizationId,
		executionId: execution.id,
		runId: dispatched.runId,
		status: dispatchedReceiptStatus(dispatched.status),
		workflowInstanceId: dispatched.workflowInstanceId,
		executionEpoch: dispatched.executionEpoch ?? 0,
	});
	return {
		handled: true,
		execution: recorded ?? execution,
		dispatched: recorded !== undefined,
	};
}

/** Terminalize a claimed receipt only after Workflow-level dispatch retries exhaust. */
export async function failOsGadgetApprovalDispatch(
	context: GadgetApprovalSettlementContext,
	approval: TediApprovalRequest,
	error: unknown,
): Promise<OsGadgetExecutionRow | null> {
	const payload = approvalPayload(approval);
	if (!payload) return null;
	return (
		(await failClaimedOsGadgetExecution(coreQueryDb(context.env), {
			organizationId: approval.orgId,
			executionId: payload.executionId,
			runId: payload.executionId,
			error: error instanceof Error ? error.message : String(error),
		})) ?? null
	);
}
