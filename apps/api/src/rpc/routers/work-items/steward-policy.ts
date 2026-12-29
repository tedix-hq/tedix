import { ExternalAgentWorkManagementGrantSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import { getExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principal-reads";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { workItemCreatedByActor } from "@tedix/db/queries/work-items/specification-access";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { requireOrgId } from "../../org-scope";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { verifiedActiveWorkActor } from "../work-items-principal";
import { requireOwnerAdminWorkItemAuthor } from "./access-guards";
import {
	canCompleteOwnSucceededAttempt,
	leadAgentCompletion,
} from "./attempt-completion-policy";
import { canWithdrawOwnProposal } from "./proposal-withdrawal";
import { workItemOperatorAuthor } from "./operator-policy";
import {
	hasWorkAcceptanceScope,
	WORK_ACCEPT_SCOPE,
} from "./work-authorization";

/** Routine proposals may be accepted by their verified filer or steward. */
async function canAcceptStewardshipItem(
	context: BaseContext,
	item: WorkItem,
	actor: { type: "user" | "tedi" | "external_agent"; id: string },
): Promise<boolean> {
	if (
		item.orgId !== requireOrgId(context) ||
		actor.type === "user" ||
		item.disposition !== "proposed" ||
		item.workKind !== "stewardship" ||
		!["low", "medium"].includes(item.riskLevel) ||
		!item.projectId ||
		!item.accountableOwnerId ||
		item.requiredAuthorities.length
	)
		return false;
	return (
		(item.stewardType === actor.type && item.stewardId === actor.id) ||
		(item.accountableOwnerType === actor.type &&
			item.accountableOwnerId === actor.id) ||
		(await workItemCreatedByActor(context.db, {
			orgId: item.orgId,
			workItemId: item.id,
			actor,
		}))
	);
}

const REFUSED_STEP = {
	specification: "change",
	completion: "complete",
	cancellation: "cancel",
} as const;

export async function workItemStewardActor(
	context: BaseContext,
	item: WorkItem,
	action: "specification" | "completion" | "cancellation",
	reason?: string,
	{ allowOwnedProposal = false, allowCreatorWithdrawal = false } = {},
) {
	if (item.orgId !== requireOrgId(context))
		throw createError(ErrorCodes.FORBIDDEN, "Access denied to this Work Item");
	const actor = await verifiedActiveWorkActor(context, item.orgId);
	if (actor.type === "user") {
		if (
			action === "completion" &&
			item.handedInAt &&
			item.reviewPolicy === "approval" &&
			item.reviewerId === actor.id
		)
			return actor;
		if (
			action === "cancellation" &&
			allowCreatorWithdrawal &&
			(await canWithdrawOwnProposal(context, item, actor))
		) {
			if (!reason?.trim())
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Say why you are withdrawing this proposal",
				);
			return { ...actor, creatorWithdrawal: true };
		}
		return {
			type: "user" as const,
			id:
				action === "specification"
					? await requireOwnerAdminWorkItemAuthor(context, item.orgId)
					: await workItemOperatorAuthor(context, item, action),
		};
	}
	if (
		action === "specification" &&
		(await canAcceptStewardshipItem(context, item, actor))
	)
		return { ...actor, canAssignExecutor: !item.executorId };
	if (
		actor.type === "external_agent" &&
		action === "completion" &&
		(await canCompleteOwnSucceededAttempt(context, item, actor))
	)
		return actor;
	if (actor.type === "external_agent" && action === "completion") {
		const delegated = await leadAgentCompletion(context, item, actor);
		if (delegated)
			return {
				type: actor.type,
				id: actor.id,
				sessionId: actor.sessionId,
				delegatedCompletion: delegated,
			};
	}
	if (actor.type === "external_agent" && action !== "completion") {
		const principal = await getExternalAgentPrincipal(context.db, {
			organizationId: item.orgId,
			principalId: actor.id,
		});
		const grant = ExternalAgentWorkManagementGrantSchema.safeParse(
			principal?.metadata?.workManagement,
		);
		if (
			principal?.status === "active" &&
			grant.success &&
			grant.data.actions.includes(action) &&
			("scope" in grant.data
				? grant.data.scope === "organization" ||
					item.projectId === grant.data.projectId
				: !!item.sourceIntentId &&
					grant.data.sourceIntentPrefixes.some((prefix) =>
						item.sourceIntentId!.startsWith(prefix),
					))
		) {
			const { data: attempts } = await listWorkItemAttempts(context.db, {
				orgId: item.orgId,
				workItemId: item.id,
				limit: 1,
			});
			if (
				!["queued", "running", "waiting", "retrying"].includes(
					attempts[0]?.runtimeState ?? "",
				)
			)
				return {
					...actor,
					canAssignExecutor: grant.data.actions.includes("assignment"),
					canMoveProject:
						"scope" in grant.data && grant.data.scope === "organization",
				};
		}
	}
	if (actor.type === "tedi") {
		if (
			(action !== "cancellation" ||
				(allowOwnedProposal && item.disposition === "proposed")) &&
			((item.accountableOwnerType === "tedi" &&
				item.accountableOwnerId === actor.id) ||
				(item.stewardType === "tedi" && item.stewardId === actor.id))
		)
			return actor;
		if (action === "cancellation") {
			const project = item.projectId
				? await getProjectByIdForOrganization(
						context.db,
						item.orgId,
						item.projectId,
					)
				: undefined;
			const lastChanged = Date.parse(item.updatedAt ?? item.createdAt);
			if (
				project?.leadTediId === actor.id &&
				lastChanged <= Date.now() - 7 * 24 * 3600 * 1000 &&
				reason?.trim()
			)
				return actor;
		} else if (
			action === "specification" &&
			item.projectId &&
			(
				await getProjectByIdForOrganization(
					context.db,
					item.orgId,
					item.projectId,
				)
			)?.leadTediId === actor.id
		)
			return actor;
	}
	if (action === "cancellation" && allowCreatorWithdrawal) {
		if (
			item.disposition === "proposed" &&
			(await workItemCreatedByActor(context.db, {
				orgId: item.orgId,
				workItemId: item.id,
				actor,
			}))
		) {
			if (!reason?.trim())
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Withdrawing your proposal requires a reason",
				);
			// The mutation repeats all eligibility checks in its UPDATE predicate.
			return { ...actor, creatorWithdrawal: true };
		}
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		action === "completion" && actor.type === "external_agent"
			? "Work Item completion requires its owner or steward; an agent may complete only its own latest succeeded Attempt (coding Work requires delivery proof; dispatched Work requires its full outcome declaration) or, as the owner's configured lead agent, Work whose latest Attempt settled succeeded (with or without a commit) or landed_unverified with a commit, and not accepted credentials, payment or messaging actions"
			: `Only this Work Item's owner or steward can ${REFUSED_STEP[action]} it. Ask them in a comment with add_work_item_comment and say why.${
					action === "cancellation" && actor.type === "tedi"
						? " A tedi can also cancel an item in a project it leads after seven days without a change, with a reason."
						: ""
				}${action === "cancellation" && allowCreatorWithdrawal ? " You may also take back your own untouched, never-accepted proposal with a reason, a work.created event for your identity, no run, no other person or agent comment and no accepted Work depending on it." : ""}`,
	);
}

/**
 * Who may fix a Work Item's acceptance contract.
 *
 * Acceptance is the step that makes an item executable, and it used to require
 * an owner/admin USER — so an agent could create work but never start it, and
 * every autonomous change needed a human even for hygiene-class work. Tedix is
 * an agent-native factory, so a gateway-verified external agent or tedi may
 * accept under ITS OWN principal when its credential carries WORK_ACCEPT_SCOPE.
 *
 * This is about attribution and least privilege as much as capability: an agent
 * driving the owner's CLI OAuth session could already accept, and the board
 * recorded a human who had not acted. It now records who actually did.
 *
 * An owner/admin still accepts without any extra scope; project member
 * operators use their explicit project policy. Routine stewardship proposals
 * may also be accepted by their verified filer, owner or steward. Other
 * principals fail closed with the scope named.
 */
export async function workItemAcceptanceActor(
	context: BaseContext,
	orgId: string,
	item?: WorkItem,
): Promise<{ type: "user" | "tedi" | "external_agent"; id: string }> {
	const actor = await verifiedActiveWorkActor(context, orgId);
	if (actor.type === "user") {
		return {
			type: "user",
			id: item
				? await workItemOperatorAuthor(context, item, "acceptance")
				: await requireOwnerAdminWorkItemAuthor(
						context,
						orgId,
						"Work Item acceptance",
					),
		};
	}
	if (item && (await canAcceptStewardshipItem(context, item, actor)))
		return { type: actor.type, id: actor.id };
	if (context.ownerHostSessionId) {
		await requireOwnerAdminWorkItemAuthor(
			context,
			orgId,
			"Work Item acceptance",
		);
	}
	if (!hasWorkAcceptanceScope(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Work Item acceptance by a ${actor.type} principal requires the ${WORK_ACCEPT_SCOPE} scope`,
		);
	}
	return { type: actor.type, id: actor.id };
}
