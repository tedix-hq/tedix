import { getActiveMemberUserIdForSubject } from "@tedix/db/queries/agent-decisions";
import {
	getExternalAgentPrincipal,
	getExternalAgentPrincipalByCredential,
	listExternalAgentPrincipalsRepresentingUser,
} from "@tedix/db/queries/external-agent-identity/principal-reads";
import { listExternalAgentSessionKeys } from "@tedix/db/queries/external-agent-identity/session-reads";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { observedLearningActor } from "./learning-interaction-recorder";

type LearningActor = ReturnType<typeof observedLearningActor>;

export type JournalContext = Pick<
	BaseContext,
	| "db"
	| "authType"
	| "user"
	| "userId"
	| "tediId"
	| "descopeUserId"
	| "serviceAccount"
	| "apiKey"
	| "externalAgentPrincipalId"
>;

/** The person an external-agent principal acts for, when its binding says so. */
function representedUserId(
	principal: Awaited<ReturnType<typeof getExternalAgentPrincipal>>,
): string | null {
	if (!principal) return null;
	if (principal.credentialBindingType === "owner_user")
		return principal.credentialBindingId;
	const represented = principal.metadata.representedUserId;
	return typeof represented === "string" && represented.trim()
		? represented
		: null;
}

/**
 * The accountable actor a journaled decision is stamped with. An external
 * Agent-Session call carries no user/api-key identity of its own, so the
 * decision is attributed to the person or credential its principal represents —
 * the same identity the Feed and the morning review look it up by.
 */
export async function journalActor(
	context: JournalContext,
	orgId: string,
): Promise<LearningActor> {
	const actor = observedLearningActor(context);
	if (actor.actorType !== "unknown" && actor.actorId) return actor;
	if (context.externalAgentPrincipalId) {
		const principal = await getExternalAgentPrincipal(context.db, {
			organizationId: orgId,
			principalId: context.externalAgentPrincipalId,
		});
		const represented = representedUserId(principal);
		if (represented) return { actorType: "user", actorId: represented };
		if (principal?.credentialBindingType === "api_key")
			return {
				actorType: "api_key",
				actorId: principal.credentialBindingId,
			};
		if (principal) return { actorType: "service", actorId: principal.id };
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Recording an agent decision requires an identified caller",
	);
}

/**
 * The identities whose recorded decisions this viewer may see: the caller's own
 * credential plus, for external agents and the people they act for, the
 * principal's bound credential and its sessions' Agent-Session keys (journaled
 * as `threadId`). A decision recorded by any of those counts as the viewer's
 * own agents' work.
 */
export async function viewerDecisionScopes(
	context: JournalContext,
	orgId: string,
): Promise<{
	actors: Array<{ actorType: LearningActor["actorType"]; actorId: string }>;
	threadIds: string[];
} | null> {
	const viewer = observedLearningActor(context);
	const actors: Array<{
		actorType: LearningActor["actorType"];
		actorId: string;
	}> =
		viewer.actorType !== "unknown" && viewer.actorId
			? [{ actorType: viewer.actorType, actorId: viewer.actorId }]
			: [];
	const principalIds = new Set<string>();
	if (context.externalAgentPrincipalId) {
		principalIds.add(context.externalAgentPrincipalId);
		const principal = await getExternalAgentPrincipal(context.db, {
			organizationId: orgId,
			principalId: context.externalAgentPrincipalId,
		});
		const represented = representedUserId(principal);
		if (represented) actors.push({ actorType: "user", actorId: represented });
		if (principal?.credentialBindingType === "api_key")
			actors.push({
				actorType: "api_key",
				actorId: principal.credentialBindingId,
			});
		if (principal) actors.push({ actorType: "service", actorId: principal.id });
	}
	if (context.apiKey?.id) {
		const bound = await getExternalAgentPrincipalByCredential(context.db, {
			organizationId: orgId,
			credentialBindingId: context.apiKey.id,
		});
		if (bound) {
			principalIds.add(bound.id);
			const represented = representedUserId(bound);
			if (represented) actors.push({ actorType: "user", actorId: represented });
		}
	}
	if (viewer.actorType === "user" && viewer.actorId) {
		const userId =
			context.userId ??
			(await getActiveMemberUserIdForSubject(context.db, {
				organizationId: orgId,
				subject: viewer.actorId,
			}));
		if (userId && userId !== viewer.actorId)
			actors.push({ actorType: "user", actorId: userId });
		for (const principal of await listExternalAgentPrincipalsRepresentingUser(
			context.db,
			{ organizationId: orgId, userId: userId ?? viewer.actorId },
		)) {
			principalIds.add(principal.id);
			if (principal.credentialBindingType === "api_key")
				actors.push({
					actorType: "api_key",
					actorId: principal.credentialBindingId,
				});
		}
	}
	const threadIds = principalIds.size
		? await listExternalAgentSessionKeys(context.db, {
				organizationId: orgId,
				principalIds: [...principalIds],
			})
		: [];
	if (!actors.length && !threadIds.length) return null;
	return { actors, threadIds };
}
