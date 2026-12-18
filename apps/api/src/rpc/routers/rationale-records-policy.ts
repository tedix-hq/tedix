/**
 * Rationale record policy: org scoping for reads and writes, execution-link
 * and proof rules, completion idempotency, and deterministic idempotency ids.
 */

import { isPlatformPrincipal } from "@tedix/auth/types";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireOrgId } from "../org-scope";

export async function rationaleIdempotencyUuid(input: {
	organizationId: string;
	tediId: string;
	key: string;
}): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(
				`${input.organizationId}\u0000${input.tediId}\u0000${input.key}`,
			),
		),
	);
	// UUIDv8 marks this as an application-defined deterministic UUID while the
	// RFC 4122 variant keeps it compatible with existing UUID contracts.
	digest[6] = (digest[6]! & 0x0f) | 0x80;
	digest[8] = (digest[8]! & 0x3f) | 0x80;
	const hex = Array.from(digest.slice(0, 16), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Resolve the org a write should be attributed to, enforcing the
 * org-from-context invariant: a non-platform caller may only write records for
 * their own org and may not pass a foreign `orgId`. Platform principals may
 * write cross-org.
 */
export function resolveWriteOrgId(
	context: BaseContext,
	requestedOrgId: string,
): string {
	if (isPlatformPrincipal(context)) return requestedOrgId;
	const orgId = requireOrgId(context);
	if (requestedOrgId !== orgId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Cannot write a rationale record for another organization",
		);
	}
	return orgId;
}

/**
 * The org to scope a read to: undefined for platform principals (full
 * cross-org access), the caller's org otherwise. Fails closed when a
 * non-platform caller has no org context (never returns unscoped).
 */
export function orgScopeForRead(context: BaseContext): string | undefined {
	if (isPlatformPrincipal(context)) return undefined;
	const orgId = requireOrgId(context);
	return orgId;
}

/**
 * The org a record must belong to. The caller's own organization always
 * applies; only a platform principal with no organization is unscoped.
 */
export function recordOrgScope(context: BaseContext): string | undefined {
	return context.organizationId ?? orgScopeForRead(context);
}

export function isIdempotentRationaleCompletion(
	currentStatus: string,
	requestedStatus: string,
	options?: { proofRefProvided?: boolean },
): boolean {
	if (currentStatus !== "pending" && currentStatus === requestedStatus) {
		return true;
	}
	// A proof-less `success` claim is stored as `unverified` (proof gate),
	// so a replay of the same proof-less claim is idempotent, not an error.
	return (
		currentStatus === "unverified" &&
		requestedStatus === "success" &&
		!options?.proofRefProvided
	);
}

/**
 * Every rationale record is an evidence-linked decision episode.
 * True when the input carries at least one execution link.
 */
export function hasRationaleExecutionLink(input: {
	runId?: string;
	workItemId?: string;
	toolCallRefs?: string[];
}): boolean {
	return Boolean(
		input.runId?.trim() ||
		input.workItemId?.trim() ||
		(input.toolCallRefs && input.toolCallRefs.length > 0),
	);
}

/**
 * Proof for a write+close `success`: an explicit proofRef wins; otherwise the
 * record's own execution link is the proof span (the outcome was observed in
 * the same span the decision executed in). Two-step `complete` calls get NO
 * such fallback — the outcome may occur outside the original span.
 *
 * NOTE: a proofRef derived here is SELF-ATTESTED — the caller supplied the
 * runId/toolCallRef it is "proved" by. That is acceptable for the rationale
 * record itself (it stays span-checkable and auditable), but consumers that
 * treat success episodes as training evidence must corroborate independently:
 * the trajectory miner (`listLinkedSuccessfulEpisodes`) fail-closes any runId
 * that is neither a completed `skill_runs` row nor present in the
 * `tedi_runtime_events` run ledger.
 */
export function deriveWriteAndCloseProofRef(input: {
	proofRef?: {
		kind: "run" | "tool_call" | "artifact" | "work_item";
		ref: string;
	};
	runId?: string;
	workItemId?: string;
	toolCallRefs?: string[];
}):
	| { kind: "run" | "tool_call" | "artifact" | "work_item"; ref: string }
	| undefined {
	if (input.proofRef) return input.proofRef;
	if (input.runId?.trim()) return { kind: "run", ref: input.runId };
	const toolCallRef = input.toolCallRefs?.[0];
	if (toolCallRef) return { kind: "tool_call", ref: toolCallRef };
	if (input.workItemId?.trim())
		return { kind: "work_item", ref: input.workItemId };
	return undefined;
}
