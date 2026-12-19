import { isProjectAppIssuer } from "./descope-app-issuer";
import type { ClaimsAuditEvent, ValidateOptions } from "./types";

/** Normalize an `aud` claim, which is a string or an array per RFC 7519. */
function audienceList(raw: unknown): string[] {
	if (typeof raw === "string") return [raw];
	if (Array.isArray(raw)) return raw.filter((a) => typeof a === "string");
	return [];
}

/**
 * Pure: what would audience and issuer enforcement have done for this token?
 *
 * Compare the audience to this surface's expectations and the issuer to
 * the canonical project ID. The caller preserves the original app issuer;
 * a Descope app issuer of the same project counts as expected.
 *
 * A token with no `aud` at all is NOT counted as a rejection — Tedix's own
 * session JWTs are not guaranteed to carry one (that is project-level JWT
 * template config), so treating absence as failure would swamp the signal with
 * traffic that enforcement would have to special-case anyway. It is reported
 * separately via `missingAudienceClaim` so the decision stays visible.
 */
export function computeClaimsAudit(
	audit: NonNullable<ValidateOptions["auditClaims"]>,
	claims: { aud?: unknown; iss?: unknown },
	projectId: string,
): ClaimsAuditEvent {
	const actualAudiences = audienceList(claims.aud);
	const satisfiesExpected = actualAudiences.some((a) =>
		audit.expected.includes(a),
	);
	const actualIssuer = typeof claims.iss === "string" ? claims.iss : "";
	const wouldRejectAudience = actualAudiences.length > 0 && !satisfiesExpected;
	const wouldRejectIssuer =
		actualIssuer !== projectId && !isProjectAppIssuer(actualIssuer, projectId);
	return {
		surface: audit.surface,
		expectedAudiences: audit.expected,
		actualAudiences,
		wouldRejectAudience,
		passedOnlyViaProjectId:
			!satisfiesExpected && actualAudiences.includes(projectId),
		missingAudienceClaim: actualAudiences.length === 0,
		expectedIssuer: projectId,
		actualIssuer,
		wouldRejectIssuer,
		wouldReject: wouldRejectAudience || wouldRejectIssuer,
	};
}

const CLAIMS_AUDIT_REPEAT_MS = 60 * 60 * 1000;
const CLAIMS_AUDIT_MAX_FINDINGS = 64;
const claimsAuditFindings = new Map<string, { at: number; repeats: number }>();

/**
 * Default audit reporter, with the same shape on every surface so a single
 * log query covers the rollout window. Emits claim values (`aud`, `iss`,
 * `surface`) but never the token itself.
 *
 * Tokens that pass every check are not logged. A flagged token repeats the
 * same finding on every request, so each isolate logs one finding at most
 * once an hour; `repeats` counts the identical tokens it skipped since then.
 */
export function reportClaimsAudit(
	event: ClaimsAuditEvent,
	now = Date.now(),
): void {
	if (
		!event.wouldReject &&
		!event.passedOnlyViaProjectId &&
		!event.missingAudienceClaim
	)
		return;
	const key = JSON.stringify([
		event.surface,
		event.actualAudiences,
		event.actualIssuer,
		event.wouldReject,
		event.passedOnlyViaProjectId,
		event.missingAudienceClaim,
	]);
	const seen = claimsAuditFindings.get(key);
	if (seen && now - seen.at < CLAIMS_AUDIT_REPEAT_MS) {
		seen.repeats++;
		return;
	}
	if (!seen && claimsAuditFindings.size >= CLAIMS_AUDIT_MAX_FINDINGS)
		claimsAuditFindings.delete(claimsAuditFindings.keys().next().value!);
	claimsAuditFindings.set(key, { at: now, repeats: 0 });
	console.warn({
		event: "auth.claims_audit",
		...event,
		repeats: seen?.repeats ?? 0,
	});
}
