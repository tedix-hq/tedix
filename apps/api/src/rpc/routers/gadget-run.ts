import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import type { WorkItemExecutionPreflight } from "@tedix/api-contract/schemas/work-execution";
import {
	dispatchGovernedGadgetExecution,
	dispatchedReceiptStatus,
} from "../../services/os-gadget-execution-dispatch";
import {
	authorizeGadgetInference,
	gadgetPreflightSubject,
} from "../../services/os-gadget-execution-preflight";
import { ensureWorkspaceTediRole } from "../../services/os-workspace-tedi-role";
import { resolveWorkItemExecutionPreflight } from "../../services/work-item-execution-preflight";
import { createError, ErrorCodes } from "../orpc";
import {
	APPROVAL_WORKFLOW_UNAVAILABLE,
	cancelDuplicateGadgetApproval,
	parkGadgetApproval,
} from "./gadget-run-approval";
import { resolveGadgetRunPreflight } from "./gadget-run-preflight";
import { createGadgetRunReceipts } from "./gadget-run-receipts";
import { runOs } from "./os-workspace-gadgets";
import { requireGadget, requireWorkspace } from "./workspace-guards";
import { mapGadgetExecution } from "./workspace-mappers";
import { resolveCreator } from "./workspace-request-context";

export const gadgetsRun = runOs.gadgets.run.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const workspace = await requireWorkspace(context, input.workspaceId);
		const creator = resolveCreator(context);
		const orgId = gadget.organizationId;
		const { executionId, requestFingerprint, readExisting, persist } =
			await createGadgetRunReceipts(context, gadget, input);
		const existing = await readExisting();
		if (existing) return { execution: mapGadgetExecution(context, existing) };

		const {
			revision,
			manifest,
			requested,
			executable,
			grantedResources,
			reasons,
		} = await resolveGadgetRunPreflight(context, gadget, input);
		const baseReceipt = {
			id: executionId,
			organizationId: orgId,
			workspaceId: gadget.workspaceId,
			gadgetId: gadget.id,
			revisionId: revision?.id ?? null,
			revision: revision?.revision ?? null,
			input: input.input === undefined ? null : JSON.stringify(input.input),
			tediId: input.tediId,
			workItemId: input.workItemId ?? null,
			runtimeEnvironment: context.env.ENVIRONMENT ?? null,
			agentSessionId: context.externalAgentSessionId ?? null,
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: new Date().toISOString(),
			resourceAccessEnvelope: JSON.stringify({
				version: 1,
				sources: grantedResources.map(
					({ slot: _slot, name: _name, ...source }) => source,
				),
			}),
		};

		const denyReceipt = async (
			denialReasons: string[],
			decisions?: WorkItemExecutionPreflight["decisions"],
		) => {
			const row = await persist({
				...baseReceipt,
				status: "denied",
				grantedCapabilities: JSON.stringify([]),
				policyDecision: JSON.stringify({
					requestFingerprint,
					allowed: false,
					reasons: denialReasons,
					...(decisions ? { decisions } : {}),
				}),
			});
			return { execution: mapGadgetExecution(context, row) };
		};

		// Manifest-level failures deny before governed policy and budget checks.
		if (reasons.length > 0 || !manifest) {
			return denyReceipt(
				reasons.length > 0 ? reasons : ["app has no revision to run"],
			);
		}
		if (!revision) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Runnable app revision disappeared after admission",
			);
		}
		if (typeof executable === "string") {
			return denyReceipt([executable]);
		}

		// Use the shared work-item preflight on a subject derived from the app.
		const preflight = await resolveWorkItemExecutionPreflight({
			db: context.db,
			env: context.env,
			workItem: gadgetPreflightSubject({
				subjectId: input.workItemId ?? executionId,
				orgId,
				tediId: input.tediId,
				requestedCapabilities: requested,
			}),
		});
		if (
			preflight.status === "blocked" ||
			preflight.status === "not_configured"
		) {
			return denyReceipt(
				preflight.blockingReasons.length > 0
					? preflight.blockingReasons
					: ["capability preflight blocked the dispatch"],
				preflight.decisions,
			);
		}
		if (
			preflight.status === "needs_approval" ||
			input.approvalMode === "required"
		) {
			const parked = await parkGadgetApproval(context, {
				executionId,
				orgId,
				tediId: input.tediId,
				gadgetId: gadget.id,
				gadgetName: gadget.name,
				skillSlug: executable.slug,
			});
			if (!parked) {
				return denyReceipt(
					[APPROVAL_WORKFLOW_UNAVAILABLE],
					preflight.decisions,
				);
			}
			const row = await persist({
				...baseReceipt,
				status: "awaiting_approval",
				approvalRequestId: parked.approvalRequestId,
				grantedCapabilities: JSON.stringify(requested),
				policyDecision: JSON.stringify({
					requestFingerprint,
					allowed: false,
					reasons: [
						input.approvalMode === "required"
							? "the caller requires explicit human approval before dispatch"
							: "the active policy requires human approval before autonomous dispatch",
					],
					decisions: preflight.decisions,
				}),
			});
			if (row.approvalRequestId !== parked.approvalRequestId) {
				await cancelDuplicateGadgetApproval(context, orgId, parked);
			}
			return { execution: mapGadgetExecution(context, row) };
		}

		const budget = await authorizeGadgetInference(context, {
			orgId,
			tediId: input.tediId,
			runtimeProfileId: preflight.runtimeProfile?.id ?? null,
			executionId,
		});
		if (!budget.allowed) {
			return denyReceipt(
				[`billing_denied: ${budget.code}`],
				preflight.decisions,
			);
		}
		// A parked run records no role, even when its approval resumes it.
		await ensureWorkspaceTediRole(context, {
			organizationId: orgId,
			workspaceId: workspace.id,
			tediId: input.tediId,
			note: "App run executor",
		});

		// The receipt ID is the runtime run ID, so retries dedupe there too.
		const dispatched = await dispatchGovernedGadgetExecution(context, {
			executionId,
			orgId,
			tediId: input.tediId,
			workItemId: input.workItemId ?? null,
			executable,
			input: input.input,
			idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
			resourceAccessEnvelope: OsDerivedAccessEnvelopeSchema.parse(
				JSON.parse(baseReceipt.resourceAccessEnvelope),
			),
			contextEnvelope: {
				version: 1,
				organizationId: orgId,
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
		const row = await persist({
			...baseReceipt,
			status: dispatchedReceiptStatus(dispatched.status),
			grantedCapabilities: JSON.stringify(requested),
			policyDecision: JSON.stringify({
				requestFingerprint,
				allowed: true,
				reasons: [],
				decisions: preflight.decisions,
			}),
			runId: dispatched.runId,
			workflowInstanceId: dispatched.workflowInstanceId ?? null,
			executionEpoch: dispatched.executionEpoch ?? 0,
			billingReservationId: budget.reservationId,
		});
		return { execution: mapGadgetExecution(context, row) };
	},
);
