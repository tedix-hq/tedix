import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { canonicalDigest, canonicalJson } from "../../lib/blueprint-digest";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { getPersonalResourceDelegation } from "@tedix/db/queries/personal-resource-delegations";
import { validatePersonalRunSources } from "../../services/personal-resource-delegation-run";
import { personalDelegationSource } from "../../services/personal-resource-delegation-source";
import {
	type OsDerivedResourceAccess,
	OsDerivedAccessEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { OsWorkspaceResourceSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { WorkItemExecutionPreflight } from "@tedix/api-contract/schemas/work-execution";
import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import {
	createOsGadgetExecution,
	getOsGadgetExecution,
} from "@tedix/db/queries/os-workspaces/executions";
import { getTediOrganizationId } from "@tedix/db/queries/tedi-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { cancelPendingApprovalRequest } from "@tedix/db/queries/owner-tool-approvals/pending";
import type {
	NewOsGadgetExecutionRow,
	OsGadgetExecutionRow,
} from "@tedix/db/schema/os-gadget-executions";
import {
	dispatchGovernedGadgetExecution,
	dispatchedReceiptStatus,
} from "../../services/os-gadget-execution-dispatch";
import {
	authorizeGadgetInference,
	gadgetPreflightSubject,
	resolveGadgetExecutable,
} from "../../services/os-gadget-execution-preflight";
import { resolveWorkItemExecutionPreflight } from "../../services/work-item-execution-preflight";
import { resolveWorkspaceResourceAvailability } from "../../services/os-workspace-resource-availability";
import { isUniqueConstraintError } from "@tedix/db/utils/unique-constraint";
import { mapGadgetExecution } from "./workspace-mappers";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { requireGadget, requireWorkspace } from "./workspace-guards";
import { ensureWorkspaceTediRole } from "../../services/os-workspace-tedi-role";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { readWorkspaceExecutionOutput } from "./os-workspace-executions";
import { runOs } from "./os-workspace-gadgets";

// =============================================================================
// GOVERNED GADGET EXECUTION — dispatch through skill-runtime
// =============================================================================

/**
 * Deterministic execution id for a caller idempotency key, mirroring
 * skill-runtime's `deriveIdempotentRunId` (SHA-256 → UUID-shaped, version 8):
 * the execution id IS the dispatched run id, so a duplicate key derives the
 * same receipt identity here and the same run identity in the runtime.
 */
async function deriveGadgetExecutionId(input: {
	orgId: string;
	gadgetId: string;
	runtimeEnvironment: string;
	approvalMode: "policy" | "required";
	idempotencyKey: string;
}): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			[
				"os-gadget-execution",
				input.orgId,
				input.gadgetId,
				`runtime-environment:${input.runtimeEnvironment}`,
				`approval-mode:${input.approvalMode}`,
				input.idempotencyKey,
			].join("\0"),
		),
	);
	const bytes = new Uint8Array(digest).slice(0, 16);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The template's owned-tedi guard: the tedi must live in the caller's organization. */
async function requireOwnedTedi(
	context: BaseContext,
	tediId: string,
	organizationId: string,
): Promise<void> {
	const tediOrganizationId = await getTediOrganizationId(context.db, tediId);
	if (tediOrganizationId !== organizationId) {
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	}
}

const APPROVAL_WORKFLOW_UNAVAILABLE =
	"The app run could not start because the approval workflow is unavailable.";

/**
 * Park a governed run for human approval as a REAL approval card.
 *
 * The shared approval Workflow is the durable continuation owner. A resolver
 * only flips the D1 approval latch and signals that Workflow; the Workflow
 * rechecks policy and budget, claims this exact receipt, and resumes it without
 * a second browser or API action.
 */
async function parkGadgetApproval(
	context: BaseContext,
	params: {
		executionId: string;
		orgId: string;
		tediId: string;
		gadgetId: string;
		gadgetName: string;
		skillSlug: string;
	},
): Promise<{ approvalRequestId: string; workflowId: string } | null> {
	const workflow = context.env.APPROVAL_WORKFLOW;
	if (!workflow) return null;

	const id = crypto.randomUUID();
	const now = new Date();
	const ttlHours = 72;
	const workflowId = `approval-${id}`;
	await createApprovalRequest(context.db, {
		id,
		tediId: params.tediId,
		orgId: params.orgId,
		actionType: "os_gadget_execution",
		description: `Gadget "${params.gadgetName}" requests dispatch of skill ${params.skillSlug} (execution ${params.executionId})`,
		payload: {
			executionId: params.executionId,
			gadgetId: params.gadgetId,
			skillSlug: params.skillSlug,
		},
		createdAt: now.toISOString(),
		expiresAt: new Date(
			now.getTime() + ttlHours * 60 * 60 * 1000,
		).toISOString(),
		workflowId,
	});
	try {
		await workflow.create({
			id: workflowId,
			params: {
				approvalRequestId: id,
				tediId: params.tediId,
				orgId: params.orgId,
				ttlHours,
			},
		});
	} catch (error) {
		console.error("Failed to start gadget approval workflow", {
			exception: safeExceptionTopology(error),
		});
		await cancelPendingApprovalRequest(context.db, {
			id,
			organizationId: params.orgId,
			resolution: APPROVAL_WORKFLOW_UNAVAILABLE,
		});
		return null;
	}
	return { approvalRequestId: id, workflowId };
}

function parseStoredJson(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}

export const gadgetsRun = runOs.gadgets.run.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const workspace = await requireWorkspace(context, input.workspaceId);
		const creator = resolveCreator(context);
		const db = queryDb(context);
		const orgId = gadget.organizationId;

		// Keep the key's receipt identity stable so changed requests conflict
		// instead of admitting a second run.
		const executionId = input.idempotencyKey
			? await deriveGadgetExecutionId({
					orgId,
					gadgetId: gadget.id,
					runtimeEnvironment: context.env.ENVIRONMENT,
					approvalMode: input.approvalMode,
					idempotencyKey: input.idempotencyKey,
				})
			: crypto.randomUUID();
		const requestFingerprint = input.idempotencyKey
			? await canonicalDigest({
					tediId: input.tediId,
					workItemId: input.workItemId,
					input: input.input,
					capabilities: input.capabilities,
					resourceDelegationIds: input.resourceDelegationIds,
				})
			: undefined;
		const replayReceipt = async (existing: OsGadgetExecutionRow) => {
			const conflict = () =>
				baseErrorConstructors.CONFLICT({
					message:
						"This idempotency key was already used for a different app run request",
				});
			const storedFingerprint = JSON.parse(
				existing.policyDecision,
			).requestFingerprint;
			if (
				existing.tediId !== input.tediId ||
				existing.workItemId !== (input.workItemId ?? null) ||
				(storedFingerprint !== undefined &&
					storedFingerprint !== requestFingerprint)
			) {
				throw conflict();
			}

			const row = await readWorkspaceExecutionOutput(context, existing);
			if (storedFingerprint === undefined) {
				// Older receipts only record what was granted. A denied receipt
				// cannot establish that an explicit capability request matches.
				const granted = JSON.parse(row.grantedCapabilities);
				const grantsUnknown = row.status === "denied" && granted.length === 0;
				const pinnedRevision =
					input.capabilities === undefined && !grantsUnknown && row.revisionId
						? await getOsGadgetRevision(db, {
								organizationId: orgId,
								revisionId: row.revisionId,
							})
						: undefined;
				const capabilities =
					input.capabilities ??
					(pinnedRevision
						? OsGadgetManifestSchema.parse(JSON.parse(pinnedRevision.manifest))
								.capabilities
						: undefined);
				const envelope = row.resourceAccessEnvelope
					? OsDerivedAccessEnvelopeSchema.parse(
							JSON.parse(row.resourceAccessEnvelope),
						)
					: null;
				const delegationIds =
					envelope?.sources.flatMap((source) =>
						source.delegationId ? [source.delegationId] : [],
					) ?? [];
				if (
					(row.input === null
						? input.input !== undefined
						: canonicalJson(JSON.parse(row.input)) !==
							canonicalJson(input.input)) ||
					(capabilities !== undefined &&
						(grantsUnknown ||
							canonicalJson(granted) !== canonicalJson(capabilities))) ||
					canonicalJson([...new Set(delegationIds)].sort()) !==
						canonicalJson([...new Set(input.resourceDelegationIds)].sort())
				) {
					throw conflict();
				}
			}
			return row;
		};
		if (requestFingerprint !== undefined) {
			const existing = await getOsGadgetExecution(db, {
				organizationId: orgId,
				executionId,
			});
			if (existing && existing.gadgetId === gadget.id) {
				return {
					execution: mapGadgetExecution(await replayReceipt(existing)),
				};
			}
		}

		await requireOwnedTedi(context, input.tediId, orgId);
		if (input.workItemId) {
			const workItem = await getWorkItemById(
				context.db,
				input.workItemId,
				orgId,
			);
			if (!workItem) {
				throw createError(ErrorCodes.NOT_FOUND, "Work Item not found");
			}
		}

		const reasons: string[] = [];
		if (gadget.status !== "active") {
			reasons.push("app is archived");
		}
		const revision = gadget.currentRevisionId
			? await getOsGadgetRevision(db, {
					organizationId: orgId,
					revisionId: gadget.currentRevisionId,
				})
			: undefined;
		const parsedManifest = revision
			? OsGadgetManifestSchema.safeParse(parseStoredJson(revision.manifest))
			: undefined;
		const manifest = parsedManifest?.data;
		if (!parsedManifest) {
			reasons.push("app has no revision to run");
		} else if (!parsedManifest.success) {
			reasons.push("app revision manifest is invalid");
		}
		const declared = manifest?.capabilities ?? [];
		const requested = input.capabilities ?? declared;
		for (const capability of new Set(requested)) {
			if (!declared.includes(capability)) {
				reasons.push(`undeclared capability: ${capability}`);
			}
		}
		const declaredResourceGrants = manifest?.resourceGrants ?? [];
		const executable = manifest
			? await resolveGadgetExecutable(context, orgId, manifest)
			: "App has no executable revision";
		const grantedResources: Array<
			OsDerivedResourceAccess & { slot: string; name: string }
		> = [];
		if (declaredResourceGrants.length > 0) {
			const resources = await listOsWorkspaceResources(db, {
				organizationId: orgId,
				workspaceId: gadget.workspaceId,
				status: "active",
				limit: 200,
			});
			const resourcesBySlot = new Map(
				resources
					.filter((resource) => resource.slot)
					.map((resource) => [resource.slot, resource]),
			);
			let personalDelegationRows:
				| Promise<Awaited<ReturnType<typeof getPersonalResourceDelegation>>[]>
				| undefined;
			for (const grant of declaredResourceGrants) {
				const resource = resourcesBySlot.get(grant.slot);
				if (!resource) {
					reasons.push(`resource slot ${grant.slot} has no active selection`);
					continue;
				}
				const scopes = OsWorkspaceResourceSchema.shape.requiredScopes.safeParse(
					parseStoredJson(resource.requiredScopes),
				);
				if (!scopes.success) {
					reasons.push(`resource slot ${grant.slot} has invalid scopes`);
					continue;
				}
				if (resource.connectionScope === "user") {
					try {
						if (typeof executable === "string")
							throw baseErrorConstructors.BAD_REQUEST({ message: executable });
						personalDelegationRows ??= Promise.all(
							input.resourceDelegationIds.map((id) =>
								getPersonalResourceDelegation(context.db, {
									organizationId: orgId,
									id,
								}),
							),
						);
						const rows = await personalDelegationRows;
						const matching = rows.filter(
							(row) =>
								row?.resourceId === resource.id &&
								row.workspaceId === resource.workspaceId &&
								row.tediId === input.tediId &&
								row.skillId === executable.skill.id,
						);
						if (
							matching.length !== 1 ||
							!matching[0] ||
							grant.operations.some(
								(operation) => !matching[0]!.operations.includes(operation),
							)
						)
							throw baseErrorConstructors.BAD_REQUEST({
								message:
									"Select exactly one valid personal resource consent covering this app grant",
							});
						const source = {
							...personalDelegationSource(matching[0]),
							operations: grant.operations,
						};
						await validatePersonalRunSources(context, {
							tediId: input.tediId,
							skillId: executable.skill.id,
							resourceAccessEnvelope: { version: 1, sources: [source] },
						});
						grantedResources.push({
							...source,
							slot: grant.slot,
							name: resource.name,
						});
					} catch (error) {
						reasons.push(
							`resource slot ${grant.slot}: ${error instanceof Error ? error.message : "personal consent denied"}`,
						);
					}
					continue;
				}
				const availability = await resolveWorkspaceResourceAvailability(
					context,
					{
						...resource,
						requiredScopes: scopes.data,
					},
				);
				if (availability.status !== "available") {
					reasons.push(
						`resource slot ${grant.slot} is unavailable: ${availability.status}`,
					);
					continue;
				}
				grantedResources.push({
					workspaceResourceId: resource.id,
					workspaceId: resource.workspaceId,
					slot: grant.slot,
					providerId: resource.providerId,
					connectionScope: "tenant",
					requiredScopes: scopes.data,
					resourceType: resource.resourceType,
					providerResourceId: resource.providerResourceId,
					name: resource.name,
					operations: grant.operations,
				});
			}
		}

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

		/** Insert the receipt; a concurrent duplicate of the same idempotent id resolves to the first admission's receipt. */
		const persistReceipt = async (
			receipt: NewOsGadgetExecutionRow,
		): Promise<OsGadgetExecutionRow> => {
			try {
				return await createOsGadgetExecution(db, receipt);
			} catch (error) {
				if (
					requestFingerprint !== undefined &&
					isUniqueConstraintError(error)
				) {
					const existing = await getOsGadgetExecution(db, {
						organizationId: orgId,
						executionId,
					});
					if (existing && existing.gadgetId === gadget.id) {
						return replayReceipt(existing);
					}
				}
				throw error;
			}
		};

		const denyReceipt = async (
			denialReasons: string[],
			decisions?: WorkItemExecutionPreflight["decisions"],
		) => {
			const row = await persistReceipt({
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
			return { execution: mapGadgetExecution(row) };
		};

		// Fast local denial — manifest-level failures deny before governed
		// capability, policy, and budget resolution.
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

		// ---- Governed dispatch: the gadget run IS a skill-runtime run ----
		if (typeof executable === "string") {
			return denyReceipt([executable]);
		}

		// Capability/policy/approval preflight via the shared work-item execution
		// machinery, on a synthetic subject derived from the gadget manifest.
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
			const { approvalRequestId, workflowId } = parked;
			const row = await persistReceipt({
				...baseReceipt,
				status: "awaiting_approval",
				approvalRequestId,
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
			if (row.approvalRequestId !== approvalRequestId) {
				await cancelPendingApprovalRequest(context.db, {
					id: approvalRequestId,
					organizationId: orgId,
					resolution: "A concurrent app run already recorded the receipt.",
				});
				try {
					const workflow = await context.env.APPROVAL_WORKFLOW?.get(workflowId);
					await workflow?.terminate();
				} catch (error) {
					console.error(
						"Failed to terminate duplicate gadget approval workflow",
						{
							exception: safeExceptionTopology(error),
						},
					);
				}
			}
			return { execution: mapGadgetExecution(row) };
		}

		// Inference-budget admission; a denial is a receipt, not an exception.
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
		// The run is admitted, so this tedi works in the Workspace from now on. A
		// parked run records no role, not even when its approval resumes it.
		await ensureWorkspaceTediRole(context, {
			organizationId: orgId,
			workspaceId: workspace.id,
			tediId: input.tediId,
			note: "App run executor",
		});

		// Dispatch through skill-runtime — the receipt id IS the run id, so the
		// runtime's own admission dedupes an idempotent retry onto the same run.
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
		const row = await persistReceipt({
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
		return { execution: mapGadgetExecution(row) };
	},
);
