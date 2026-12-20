import type { PolicyPack } from "@tedix/db/schema/control-plane";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import type { BaseContext } from "../orpc";

/** Action written on the tedi when its policy pack pin moves to a new revision. */
const TEDI_POLICY_PACK_PINNED_ACTION = "tedi.policy_pack.pinned";

/**
 * Records a policy pin on the tedi itself so its change trail can show who
 * moved it and when. The pin has already been applied, so a failed audit
 * write is logged rather than reported as a failed pin.
 */
export async function emitPolicyPinAudit(
	context: BaseContext,
	pin: {
		organizationId: string;
		tediId: string;
		previousRevisionId: string | null;
		revisionId: string;
		version?: number;
		changeReason?: string | null;
		restoredFromRevisionId?: string;
	},
): Promise<void> {
	const actor = auditActor(context);
	await emitAuditEvent(context.db, {
		organizationId: pin.organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action: TEDI_POLICY_PACK_PINNED_ACTION,
		resourceType: "tedi",
		resourceId: pin.tediId,
		metadata: {
			previousRevisionId: pin.previousRevisionId,
			revisionId: pin.revisionId,
			version: pin.version ?? null,
			changeReason: pin.changeReason ?? null,
			restoredFromRevisionId: pin.restoredFromRevisionId ?? null,
		},
		ipAddress: context.headers.get("CF-Connecting-IP"),
		userAgent: context.headers.get("User-Agent"),
	}).catch((err) => {
		console.error(
			`[ControlPlane] Failed to emit audit event for ${TEDI_POLICY_PACK_PINNED_ACTION}`,
			{ exception: safeExceptionTopology(err) },
		);
	});
}

export async function emitPolicyPackAudit(
	context: BaseContext,
	organizationId: string,
	action:
		| "policy_pack.created"
		| "policy_pack.revised"
		| "policy_pack.archived",
	revision: PolicyPack,
): Promise<void> {
	const actor = auditActor(context);
	await emitAuditEvent(context.db, {
		organizationId: revision.organizationId ?? organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action,
		resourceType: "policy_pack",
		resourceId: revision.id,
		metadata: {
			revisionId: revision.id,
			version: revision.version,
			changeSummary: revision.changeSummary,
		},
		ipAddress: context.headers.get("CF-Connecting-IP"),
		userAgent: context.headers.get("User-Agent"),
	}).catch((err) => {
		console.error(`[ControlPlane] Failed to emit audit event for ${action}`, {
			exception: safeExceptionTopology(err),
		});
	});
}
