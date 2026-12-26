import { WORK_DELEGATION_DEFAULTS } from "@tedix/api-contract/schemas/lane-execution";
import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals/create";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { consumeOwnerToolApproval } from "@tedix/db/queries/owner-tool-approvals/consumption";
import { getApprovalAnchor } from "@tedix/db/queries/owner-tool-approvals/lookup";
import { listExternalAgentPrincipals } from "@tedix/db/queries/external-agent-identity/principal-reads";
import {
	listMachineOwners,
	listMachines,
} from "@tedix/db/queries/machines/reports";
import { canonicalDigest } from "../../lib/blueprint-digest";
import type { BaseContext } from "../orpc";
import type {
	OwnerApprovalCall,
	OwnerApprovalRecord,
	StageResult,
} from "./owner-approval-types";
import { ownerApprovalUrl } from "./owner-approval-types";
import { consumedApprovalEvidence } from "./owner-tool-call-identity";

/**
 * The Auto rule for runner enrollment: the owner's own CLI may enroll a
 * local runner identity when every bound holds —
 * - the organization runs approvals in Auto mode,
 * - the caller is an owner,
 * - the enrollment is an `aih_m2m` binding that names a machine,
 * - that machine currently reports lanes running for this same owner, and
 * - every requested scope is one a live runner identity this owner created
 *   already holds.
 * Anything else — another member, a machine that does not report for this
 * owner, or a wider or different scope set — still asks a person.
 */
export async function ownerMachineEnrollmentAutoApproves(
	context: BaseContext,
	input: {
		organizationId: string;
		/** The attested caller's Descope subject, matching `createdById`. */
		descopeUserId: string;
		/** The caller's canonical user id, matching a member `reportedBy`. */
		canonicalUserId: string | null;
		organizationMetadata: unknown;
		args: Record<string, unknown>;
	},
): Promise<boolean> {
	if (!input.canonicalUserId) return false;
	const organizationMetadata =
		input.organizationMetadata &&
		typeof input.organizationMetadata === "object" &&
		!Array.isArray(input.organizationMetadata)
			? (input.organizationMetadata as Record<string, unknown>)
			: {};
	const approvalMode =
		typeof organizationMetadata.defaultApprovalMode === "string"
			? organizationMetadata.defaultApprovalMode
			: WORK_DELEGATION_DEFAULTS.approvalMode;
	if (approvalMode !== "auto") return false;
	if (input.args.credentialBindingType !== "aih_m2m") return false;
	const argsMetadata =
		input.args.metadata &&
		typeof input.args.metadata === "object" &&
		!Array.isArray(input.args.metadata)
			? (input.args.metadata as Record<string, unknown>)
			: undefined;
	const machineName =
		typeof argsMetadata?.machineName === "string"
			? argsMetadata.machineName.trim().toLowerCase()
			: "";
	if (!machineName) return false;
	const requested = Array.isArray(input.args.scopes)
		? input.args.scopes.filter(
				(scope): scope is string => typeof scope === "string",
			)
		: [];
	if (requested.length === 0) return false;
	const [machines, owners, principals] = await Promise.all([
		listMachines(context.db, { orgId: input.organizationId }),
		listMachineOwners(context.db, { orgId: input.organizationId }),
		listExternalAgentPrincipals(context.db, {
			organizationId: input.organizationId,
			limit: 500,
		}),
	]);
	const machine = machines.find(
		(entry) => entry.machineName.toLowerCase() === machineName,
	);
	if (!machine?.online || machine.executors.length === 0) return false;
	const machineOwner = owners.get(machineName);
	if (
		machineOwner !== `user:${input.canonicalUserId}` &&
		machineOwner !== `user:${input.descopeUserId}`
	)
		return false;
	const heldScopes = new Set<string>();
	for (const principal of principals) {
		if (
			principal.status !== "active" ||
			principal.credentialBindingType !== "aih_m2m" ||
			principal.createdByType !== "user" ||
			principal.createdById !== input.descopeUserId ||
			principal.metadata?.provisionedBy !== "tedix-cli" ||
			!Array.isArray(principal.allowedScopes)
		)
			continue;
		for (const scope of principal.allowedScopes) heldScopes.add(scope);
	}
	return requested.every((scope) => heldScopes.has(scope));
}

export const OWNER_MACHINE_ENROLLMENT_REASON =
	"The owner's own CLI enrolled this runner on a machine already reporting the owner's lanes, with scopes its live runner identities already hold (organization Auto rule).";

/**
 * An enrollment request parked before the Auto rule covered it is decided by
 * policy on retry: the pending row resolves as approved and is consumed in the
 * same step, so the card cannot later fire a second enrollment. Returns the
 * approved response, or undefined when the Auto rule does not hold — the
 * caller then reports the request the way it found it.
 */
export async function policyDecidePendingEnrollment(
	context: BaseContext,
	approval: { id: string; orgId: string; payload: Record<string, unknown> },
	check: {
		organizationId: string;
		descopeUserId: string;
		canonicalUserId: string | null;
		organizationMetadata: unknown;
		work?: { id: string; version: number };
	},
	now: string,
	origin: string,
) {
	const stored = approval.payload;
	const storedArgs =
		stored.args &&
		typeof stored.args === "object" &&
		!Array.isArray(stored.args)
			? (stored.args as Record<string, unknown>)
			: {};
	if (
		!(await ownerMachineEnrollmentAutoApproves(context, {
			organizationId: check.organizationId,
			descopeUserId: check.descopeUserId,
			canonicalUserId: check.canonicalUserId,
			organizationMetadata: check.organizationMetadata,
			args: storedArgs,
		}))
	)
		return undefined;
	const resolved = await resolveApprovalRequest(context.db, approval.id, {
		status: "approved",
		resolvedBy: "policy",
		resolution: OWNER_MACHINE_ENROLLMENT_REASON,
	});
	if (!resolved) return undefined;
	const consumed = await consumeOwnerToolApproval(context.db, {
		id: approval.id,
		organizationId: approval.orgId,
		fingerprint:
			typeof stored.fingerprint === "string" ? stored.fingerprint : "",
		now,
		work: check.work,
	});
	if (!consumed) return undefined;
	return {
		approved: true,
		approvedUserId: "policy",
		evidence: await consumedApprovalEvidence(
			{
				description: resolved.description,
				resolvedBy: resolved.resolvedBy ?? "policy",
				resolvedAt: resolved.resolvedAt ?? now,
			},
			{
				presentation: "owner_request.v1",
				appSlug: typeof stored.appSlug === "string" ? stored.appSlug : null,
				toolId: typeof stored.toolId === "string" ? stored.toolId : null,
				requesterUserId:
					typeof stored.initiatedByUserId === "string"
						? stored.initiatedByUserId
						: null,
				argsDigest: await canonicalDigest(storedArgs),
			},
			now,
		),
		approvalRequestId: approval.id,
		status: "consumed",
		url: ownerApprovalUrl(origin, approval.id, true),
	};
}

/**
 * Enrollment auto-approval: an enrollment parked before the Auto rule covered
 * it is decided by policy on retry instead of waiting out a human decision.
 */
export async function decidePendingEnrollmentOnRetry(
	call: OwnerApprovalCall,
	approval: OwnerApprovalRecord,
	approvalWork: { id: string; version: number } | undefined,
): Promise<StageResult> {
	const { context, input, caller, now } = call;
	const { requester, organization, origin } = caller;
	if (
		approval.status === "pending" &&
		input.directUserCall &&
		call.enrollment &&
		requester?.role === "owner" &&
		typeof input.userId === "string"
	) {
		const decided = await policyDecidePendingEnrollment(
			context,
			approval,
			{
				organizationId: input.organizationId,
				descopeUserId: input.userId,
				canonicalUserId: requester.userId ?? null,
				organizationMetadata: organization.metadata,
				work: approvalWork,
			},
			now,
			origin,
		);
		if (decided) return decided;
	}
	return undefined;
}

/**
 * Enrollment auto-approval: enrollment stays human-reserved except for the
 * Auto rule's own-machine case: the owner's CLI on a machine already reporting
 * the owner's lanes, asking for no scope another live runner identity of theirs
 * lacks. The decision is recorded as a settled approval row, resolvedBy "policy".
 */
export async function autoApproveOwnerEnrollment(
	call: OwnerApprovalCall,
): Promise<StageResult> {
	const { context, input, agent, caller, enrollment, fingerprint, now } = call;
	const { workItemId } = agent;
	const { egress, requester, organization, origin } = caller;
	if (
		input.directUserCall &&
		enrollment &&
		!input.requestingAgent &&
		!egress &&
		requester?.role === "owner" &&
		typeof input.userId === "string" &&
		(await ownerMachineEnrollmentAutoApproves(context, {
			organizationId: input.organizationId,
			descopeUserId: input.userId,
			canonicalUserId: requester.userId ?? null,
			organizationMetadata: organization.metadata,
			args: input.args,
		}))
	) {
		const organizationName = organization.name || organization.slug;
		const reason = OWNER_MACHINE_ENROLLMENT_REASON;
		const description = `Let an app on ${requester.name || "the requesting organization member"}’s computer do work assigned in ${organizationName}. ${reason}`;
		const anchor = await getApprovalAnchor(context.db, input.organizationId);
		const id = crypto.randomUUID();
		if (anchor)
			await createApprovalRequestWithAudit(
				context.db,
				{
					id,
					orgId: input.organizationId,
					tediId: anchor.id,
					actionType: "mcp.tool_call",
					description,
					payload: {
						kind: "mcp_tool_call",
						initiatedByUserId: input.userId,
						appSlug: input.appSlug,
						toolId: input.toolId,
						target: input.target,
						args: input.args,
						fingerprint,
						approvalRule: "owner_machine_enrollment",
						approvalReason: reason,
						...(workItemId ? { workItemId } : {}),
					},
					createdAt: now,
					expiresAt: now,
					automaticApproval: { tediId: "policy", reason },
				},
				{
					organizationId: input.organizationId,
					actorId: input.userId,
					actorType: "user",
					action: "approval.approved",
					resourceType: "approval_request",
					resourceId: id,
					metadata: {
						source: "mcp.gateway",
						resolvedBy: "policy",
						appSlug: input.appSlug,
						toolId: input.toolId,
						approvalRule: "owner_machine_enrollment",
						approvalReason: reason,
					},
				},
			);
		return {
			approved: true,
			...(anchor ? { approvalRequestId: id } : {}),
			status: "policy",
			url: anchor ? call.approvalUrl(id) : origin,
			evidence: await consumedApprovalEvidence(
				{
					description,
					resolvedBy: "policy",
					resolvedAt: now,
				},
				{
					presentation: "owner_request.v1",
					appSlug: input.appSlug,
					toolId: input.toolId,
					requesterUserId: input.userId ?? null,
					argsDigest: await canonicalDigest(input.args),
				},
				now,
			),
		};
	}
	return undefined;
}
