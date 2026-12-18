import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { WorkItemPurposeError } from "@tedix/db/queries/work-items/purpose";
import {
	WorkAdmissionError,
	WorkAdmissionSpecificationError,
} from "@tedix/db/queries/work-items/admissions";
import {
	createError,
	createErrorWithData,
	createReasonedError,
	ErrorCodes,
	type BaseContext,
} from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { artifactCloseoutProblem } from "./closeout-artifact";
import { workItemOperatorAuthor } from "./operator-policy";
import { implement } from "@orpc/server";
import { hasRecoveredCommitCustody } from "./recovered-commit-custody";
import { ExternalAgentWorkManagementGrantSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import { getExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principals";
import { LaneExecutionPolicySchema } from "@tedix/api-contract/schemas/lane-execution";
import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
import { delegatedApprover } from "@tedix/db/queries/work-items/delegated-approvals";
import { requireActivePrincipal } from "@tedix/db/queries/work-items/factory-validation";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { WorkAttempt, WorkItem } from "@tedix/db/schema/work-items";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects";
import {
	getWorkItemById,
	listWorkItemsPage,
} from "@tedix/db/queries/work-items/work-item-reads";
import { workItemCreatedByActor } from "@tedix/db/queries/work-items/specification-access";
import { attemptSessionEditedWork } from "@tedix/db/queries/work-items/attempt-authority";
import { getWorkAttemptRepositoryAdmission } from "@tedix/db/queries/work-items/attempt-repository";
import {
	getWorkItemIdForAttempt,
	listWorkItemAttempts,
} from "@tedix/db/queries/work-items/attempt-reads";
import { ownerOnlyCompletionProblem } from "@tedix/db/queries/work-items/work-review-policy";
import { getRunnerChecks } from "@tedix/db/queries/runner-policy";
import { requireOrgId } from "../../org-scope";
import { withAuth } from "../../orpc-forwarded-identity";
import {
	verifiedActiveUserMembership,
	verifiedActiveWorkActor,
} from "../work-items-principal";

export const workItemsOs = implement(workItemsContract).$context<BaseContext>();
export const authOs = workItemsOs.use(withAuth);

export async function resolveWorkItemId(context: BaseContext, id: string) {
	const lowered = id.toLowerCase();
	if (lowered.length === 36) return lowered;
	const matches = await listWorkItemsPage(context.db, {
		orgId: requireOrgId(context),
		idPrefix: lowered,
		limit: 10,
	});
	if (matches.total === 0)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"No Work Item matches this prefix in this organization",
		);
	if (matches.total !== 1)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Ambiguous Work prefix (${matches.total} matches). Use a canonical id: ${matches.data.map((item) => item.id).join(", ")}`,
		);
	return matches.data[0]!.id;
}

export async function assertWorkItemAccess(context: BaseContext, id: string) {
	const workItem = await getWorkItemById(context.db, id);
	if (!workItem) {
		const orgId = context.organizationId;
		const workItemId = orgId
			? await getWorkItemIdForAttempt(context.db, { orgId, attemptId: id })
			: undefined;
		throw createError(
			ErrorCodes.NOT_FOUND,
			workItemId
				? `That id is an Attempt of Work Item ${workItemId}; pass the Work Item id`
				: "Work Item not found",
		);
	}
	const callerOrgId = requireOrgId(context);
	// Names only the CALLER's organization so an agent on the wrong
	// `--organization` can correct itself. The item's org, title or any other
	// field must never appear: that would confirm another tenant's data exists.
	if (workItem.orgId !== callerOrgId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Access denied to this Work Item: it is not in organization ${callerOrgId}; select the owning organization (tedix --organization <org>) or check the id`,
		);
	return workItem;
}

export async function requireOwnerAdminWorkItemAuthor(
	context: BaseContext,
	orgId: string,
	action = "Work Item lifecycle change",
): Promise<string> {
	const membership = await verifiedActiveUserMembership(
		context,
		orgId,
		"owner/admin",
	);
	if (
		membership?.status !== "active" ||
		(membership.role !== "owner" && membership.role !== "admin")
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			`${action} requires a current active organization owner or admin membership`,
		);
	}
	return membership.userId;
}

/**
 * Read counterpart of `requireOwnerAdminWorkItemAuthor` for owner/admin-only
 * audit views: the same membership rule, with refusals that name the read.
 */
export async function requireOwnerAdminWorkReader(
	context: BaseContext,
	orgId: string,
	purpose: string,
): Promise<string> {
	const membership = await verifiedActiveUserMembership(
		context,
		orgId,
		"owner/admin",
		purpose,
	);
	if (membership.role !== "owner" && membership.role !== "admin")
		throw createError(
			ErrorCodes.FORBIDDEN,
			`${purpose} requires a current active organization owner or admin membership`,
		);
	return membership.userId;
}

/**
 * `metadata.laneExecution` sets a Work Item's attempt, delegation and budget
 * limits, which admission trusts. Only a directly signed-in owner or admin may
 * supply it, and only as a valid policy; an agent acting through an owner's
 * session is refused too.
 */
export async function assertOwnerSetLaneExecution(
	context: BaseContext,
	orgId: string,
	metadata: Record<string, unknown> | null | undefined,
	controls?: {
		delegationDepth?: number | null;
		maxAttempts?: number | null;
		budgetShareMicros?: number | null;
	},
): Promise<void> {
	if (metadata?.childDelegation !== undefined)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Child delegation authority is set by the server",
		);
	if (
		metadata?.laneExecution === undefined &&
		controls?.delegationDepth === undefined &&
		controls?.maxAttempts === undefined &&
		controls?.budgetShareMicros === undefined
	)
		return;
	const action = "Setting a Work Item's lane execution policy";
	if (
		context.authType !== "user" ||
		context.tediId ||
		context.externalAgentPrincipalId ||
		context.externalAgentSessionId ||
		context.ownerHostSessionId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			`${action} requires a signed-in organization owner or admin, not an agent session`,
		);
	await requireOwnerAdminWorkItemAuthor(context, orgId, action);
	if (
		metadata?.laneExecution !== undefined &&
		!LaneExecutionPolicySchema.safeParse(metadata.laneExecution).success
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"metadata.laneExecution is not a valid lane execution policy",
		);
}

/**
 * Whether an external agent may complete this Work Item itself: it is
 * accepted, its latest Attempt is this agent's own (same principal and
 * verified session) and settled succeeded. Coding Work requires delivery proof;
 * accepted credential, payment or external-messaging actions stay owner-only.
 */
export async function canCompleteOwnSucceededAttempt(
	context: BaseContext,
	item: WorkItem,
	actor: { id: string; sessionId?: string | null },
): Promise<boolean> {
	if (item.disposition !== "accepted" || !actor.sessionId) return false;

	const { data } = await listWorkItemAttempts(context.db, {
		orgId: item.orgId,
		workItemId: item.id,
		limit: 1,
	});
	const latest = data[0];
	if (
		!latest ||
		latest.executorType !== "external_agent" ||
		latest.executorId !== actor.id ||
		latest.executorSessionId !== actor.sessionId ||
		latest.outcome !== "succeeded"
	)
		return false;

	return (
		!(await ownAttemptCompletionProblem(context, item, latest)) &&
		(await hasRecoveredCommitCustody(context, latest))
	);
}

/**
 * The person an owner delegation would answer for: the accountable user, or
 * the owning person of an accountable tedi. Other principal types have no
 * delegated-approvals lead agent.
 */
async function workItemDelegationOwnerId(
	context: BaseContext,
	item: WorkItem,
): Promise<string | null> {
	if (item.accountableOwnerType === "user" && item.accountableOwnerId)
		return item.accountableOwnerId;
	if (item.accountableOwnerType === "tedi" && item.accountableOwnerId) {
		const tedi = await getTediById(context.db, item.accountableOwnerId);
		if (
			tedi?.organizationId === item.orgId &&
			tedi.status === "active" &&
			!tedi.retiredAt &&
			tedi.ownerUserId
		)
			return tedi.ownerUserId;
	}
	return null;
}

/**
 * Whether the calling agent is the Work owner's configured lead agent under
 * the organization's delegated-approvals policy, completing Work whose latest
 * Attempt settled succeeded, or landed_unverified with a commit on main. The
 * returned proof fences `completeWorkItem` to that Attempt and records the
 * owner the agent acts for.
 */
export async function leadAgentCompletion(
	context: BaseContext,
	item: WorkItem,
	actor: { id: string; sessionId?: string | null },
): Promise<{
	onBehalfOf: { type: "user"; id: string };
	attemptId: string;
} | null> {
	if (item.disposition !== "accepted" || !actor.sessionId) return null;
	const checks = await getRunnerChecks(context.db, item.orgId);
	if (ownerOnlyCompletionProblem(item, checks)) return null;
	const ownerId = await workItemDelegationOwnerId(context, item);
	if (!ownerId) return null;
	const receipt = await delegatedApprover(context.db, {
		orgId: item.orgId,
		ownerId,
		actor: { type: "external_agent", id: actor.id },
	});
	if (!receipt) return null;
	const { data } = await listWorkItemAttempts(context.db, {
		orgId: item.orgId,
		workItemId: item.id,
		limit: 1,
	});
	const latest = data[0];
	if (
		!latest ||
		latest.runtimeState !== "finished" ||
		(latest.outcome !== "succeeded" && latest.outcome !== "landed_unverified")
	)
		return null;
	const settlement = WorkAttemptSettlementSchema.safeParse(
		latest.metadata?.settlement,
	).data;
	if (
		latest.outcome === "landed_unverified" &&
		!workSettlementCommits(settlement).length
	)
		return null;
	const admission = await getWorkAttemptRepositoryAdmission(context.db, latest);
	if (
		!admission ||
		admission.workItemVersion !== item.version ||
		admission.admissionSpecRevision !== item.admissionSpecRevision
	)
		return null;
	if (!(await hasRecoveredCommitCustody(context, latest))) return null;
	return {
		onBehalfOf: { type: "user", id: receipt.ownerId },
		attemptId: latest.id,
	};
}

export async function ownAttemptCompletionProblem(
	context: BaseContext,
	item: WorkItem,
	attempt: WorkAttempt,
): Promise<string | undefined> {
	const reserved = ownerOnlyCompletionProblem(
		item,
		await getRunnerChecks(context.db, item.orgId),
	);
	if (reserved) return reserved;
	const metadata = attempt.metadata;
	const settlement = WorkAttemptSettlementSchema.safeParse(
		metadata.settlement,
	).data;
	const artifact =
		settlement?.mode === "skill_revision" ||
		settlement?.mode === "runtime_app_revision" ||
		settlement?.mode === "native_sheet_revision";
	if (
		item.workKind === "coding" &&
		!artifact &&
		!workSettlementCommits(settlement).length
	)
		return "Coding closeout requires full commit IDs or verified delivery of the configured artifact.";
	const admission = await getWorkAttemptRepositoryAdmission(
		context.db,
		attempt,
	);
	if (
		!admission ||
		((admission.workItemVersion !== item.version ||
			admission.admissionSpecRevision !== item.admissionSpecRevision) &&
			!(await attemptSessionEditedWork(
				context.db,
				attempt,
				admission.workItemVersion,
				item.version,
			)))
	)
		return "The Attempt was admitted for a different Work revision. Read the current Work before retrying.";

	const result = metadata?.laneResult;
	if (
		metadata.lane !== true &&
		metadata.dispatchVersion === undefined &&
		result === undefined
	) {
		if (artifact && settlement.mode !== "skill_revision")
			return artifactCloseoutProblem(context, item, attempt, settlement);
		return item.workKind === "coding" && !artifact
			? undefined
			: "Non-coding closeout requires the Work owner or a declared dispatcher outcome.";
	}

	const declaredCompletion =
		result &&
		typeof result === "object" &&
		!Array.isArray(result) &&
		(result.outcome === "completed" ||
			result.outcome === "already_satisfied") &&
		typeof result.contractVersion === "number" &&
		result.workItemId === item.id &&
		result.workVersion === admission.workItemVersion &&
		result.contractVersion === item.acceptanceContract?.version &&
		result.outcomeText ===
			(item.acceptanceContract?.doneLooksLike ?? item.title);
	if (
		metadata.dispatchVersion !== admission.workItemVersion ||
		!declaredCompletion
	)
		return "Closeout requires a completed or already-satisfied declaration for this Work revision and its accepted outcome.";
	if (artifact)
		return artifactCloseoutProblem(context, item, attempt, settlement);
}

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

export async function workItemStewardActor(
	context: BaseContext,
	item: WorkItem,
	action: "specification" | "completion" | "cancellation",
	reason?: string,
	{ allowOwnedProposal = false } = {},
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
	throw createError(
		ErrorCodes.FORBIDDEN,
		action === "completion" && actor.type === "external_agent"
			? "Work Item completion requires its owner or steward; an agent may complete only its own latest succeeded Attempt (coding Work requires delivery proof; dispatched Work requires its full outcome declaration) or, as the owner's configured lead agent, Work whose latest Attempt settled succeeded (with or without a commit) or landed_unverified with a commit, and not accepted credentials, payment or messaging actions"
			: `Work Item ${action} requires its owner or steward; tedi cancellation requires a stale item in its led project and a reason`,
	);
}

/**
 * Dedicated scope that lets a NON-HUMAN principal fix a Work Item's acceptance
 * contract. Modelled on EARNED_DELEGATION_GOVERN_SCOPE: ordinary agent and org
 * keys fail closed, and `platform:admin` alone is deliberately NOT sufficient — the
 * MCP Work administration translates to this scope for machine credentials.
 * Owner-host sessions retain the owner's verified MCP grant and agent identity.
 */
export const WORK_ACCEPT_SCOPE = "work:accept";

export function hasWorkAcceptanceScope(
	context: Pick<
		BaseContext,
		"authType" | "apiKey" | "tediScopes" | "ownerHostSessionId" | "user"
	>,
): boolean {
	// The caller must resolve the owner-host session before using this grant.
	// Ordinary human acceptance uses membership and project operator policy.
	if (context.authType === "user") {
		return Boolean(
			context.ownerHostSessionId &&
			Array.isArray(context.user?.scopes) &&
			context.user.scopes.includes("mcp:work.admin"),
		);
	}
	const scopes = [
		...(context.apiKey?.scopes ?? []),
		...(context.tediScopes ?? []),
	];
	return scopes.includes(WORK_ACCEPT_SCOPE);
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

/** Case/portfolio writes are restricted to owner/admin humans or active,
 * gateway-verified tedi/external-agent credentials. */
export async function verifiedWorkFactoryMutator(
	context: BaseContext,
	orgId: string,
) {
	const actor = await verifiedActiveWorkActor(context, orgId);
	if (actor.type !== "user") return actor;
	return {
		type: "user" as const,
		id: await requireOwnerAdminWorkItemAuthor(
			context,
			orgId,
			"Work factory mutation",
		),
		sessionId: undefined,
		externalSessionKey: undefined,
	};
}

/**
 * An accountable owner must name a principal that is active in the
 * organization; an unknown id is only discovered later, when a hand-off
 * resolves it. "team" owners have no principal registry to check against.
 */
export async function assertActiveWorkItemOwner(
	db: DbQueryClient,
	orgId: string,
	type: WorkItem["accountableOwnerType"] | undefined,
	id: string | null | undefined,
): Promise<void> {
	if (!type || !id || type === "team") return;
	try {
		await requireActivePrincipal(db, { orgId, type, id });
	} catch (error) {
		rethrowWorkControlError(error);
	}
}

export function rethrowWorkItemPurposeError(error: unknown): void {
	if (!(error instanceof WorkItemPurposeError)) return;
	if (
		error.code === "objective_not_found" ||
		error.code === "objective_wrong_org"
	) {
		throw createError(ErrorCodes.NOT_FOUND, "Objective not found");
	}
	throw createError(ErrorCodes.BAD_REQUEST, error.message);
}

/**
 * Pass `attemptId` for a write fenced to one Attempt. A stale or paused
 * Attempt then answers CONFLICT with `data.retryable: false`, as heartbeats do,
 * so a runner stops instead of repeating the write.
 */
export function rethrowWorkItemWriteError(
	error: unknown,
	options: { attemptId?: string } = {},
): never {
	if (
		error instanceof Error &&
		error.name === "WorkFactoryError" &&
		"code" in error &&
		typeof error.code === "string"
	) {
		const code = error.code;
		if (code === "NOT_FOUND") {
			throw createError(ErrorCodes.NOT_FOUND, error.message);
		}
		if (code === "INVALID_INPUT") {
			throw createError(ErrorCodes.BAD_REQUEST, error.message);
		}
		if (
			options.attemptId &&
			(code === "STALE_ATTEMPT" || code === "ATTEMPT_PAUSED")
		) {
			throw createErrorWithData(
				ErrorCodes.CONFLICT,
				code === "STALE_ATTEMPT"
					? `STALE_ATTEMPT: Attempt ${options.attemptId} is no longer current. Stop this run and do not retry. Check the Work Item before requesting a new Attempt.`
					: error.message,
				{ reason: code, attemptId: options.attemptId, retryable: false },
			);
		}
		if (
			code === "STALE_ATTEMPT" ||
			code === "ATTEMPT_PAUSED" ||
			code === "NOT_READY"
		) {
			throw createError(ErrorCodes.CONFLICT, error.message);
		}
		if (code === "ACCEPTANCE_REQUIRED") {
			throw createError(ErrorCodes.UNPROCESSABLE_CONTENT, error.message);
		}
	}
	throw error;
}

export function rethrowWorkControlError(
	error: unknown,
	options: {
		invalidPrincipal?: "forbidden";
		notFound?: "bad_request";
		transitionConflict?: boolean;
	} = {},
): never {
	if (
		error instanceof Error &&
		error.name === "WorkControlError" &&
		"code" in error &&
		typeof error.code === "string"
	) {
		if (error.code === "NOT_FOUND")
			throw createError(
				options.notFound === "bad_request"
					? ErrorCodes.BAD_REQUEST
					: ErrorCodes.NOT_FOUND,
				error.message,
			);
		if (
			error.code === "CONFLICT" ||
			(options.transitionConflict && error.code === "INVALID_TRANSITION")
		) {
			throw createError(ErrorCodes.CONFLICT, error.message);
		}
		if (
			error.code === "INVALID_PRINCIPAL" &&
			options.invalidPrincipal === "forbidden"
		) {
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"invalid_principal",
				error.message,
			);
		}
		if (
			["INVALID_PRINCIPAL", "INVALID_TRANSITION", "NOT_ELIGIBLE"].includes(
				error.code,
			)
		) {
			throw createError(ErrorCodes.UNPROCESSABLE_CONTENT, error.message);
		}
		throw createError(ErrorCodes.BAD_REQUEST, error.message);
	}
	throw error;
}

/**
 * Auth types that affirmatively prove a human operator or an operator-issued
 * key, mirroring `CAPABILITY_MUTATION_TRUSTED_AUTH_TYPES` in `tedis/crud.ts`.
 * Every other value — including `undefined` — is untrusted for this class of
 * decision regardless of the caller's own granted scopes.
 */
const RISK_LEVEL_TRUSTED_AUTH_TYPES = new Set(["user", "apikey"]);

/**
 * A Work Item's `riskLevel` decides whether admission needs an approval at all:
 * `requiredWorkAdmissionAuthorities` returns nothing below high/critical. The
 * schema defaults the field to `medium`, and creation used to forward whatever
 * the caller sent — so a scoped harness could declare its own work `low` and
 * admit it with no proposer/disposer pair ever existing. Lowering risk AFTER
 * creation was already human-only; setting it low AT creation was not, which
 * made "never lower risk to avoid admission" an honour system.
 *
 * Risk is therefore owner-held on the same terms as `budgets`: an untrusted
 * principal's value is discarded and the server default applies. This does not
 * make every agent-created item require an approval — medium-risk work still
 * self-admits by design — it removes the ability to DODGE one. Whenever an
 * approval is required, `'self approval is forbidden'` remains a D1 trigger.
 *
 * Returns `undefined` for an untrusted caller so the single default in
 * `createWorkItem` stays the one source of truth.
 */
export function ownerHeldRiskLevel<T>(
	authType: string | undefined,
	requested: T,
): T | undefined {
	return RISK_LEVEL_TRUSTED_AUTH_TYPES.has(String(authType ?? ""))
		? requested
		: undefined;
}

export const factoryOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each handler enforces organization scope plus its operation-specific member, owner, or executor policy",
		},
		"mcp:messaging.write",
	),
);

/**
 * Every admission-plane rejection is a typed client error. `WorkAdmissionError`
 * is the evaluated verdict and carries its rejection code; a specification that
 * names unregistered pools is unprocessable and carries the missing keys. Any
 * other `WorkControlError` here is a CAS or eligibility conflict. Nothing from
 * this plane may fall through as a 500.
 */
export function rethrowAdmissionError(error: unknown): never {
	if (error instanceof WorkAdmissionSpecificationError) {
		throw baseErrorConstructors.UNPROCESSABLE_CONTENT({
			message: error.message,
			data: { missingResourceKeys: error.missingResourceKeys },
			cause: error,
		});
	}
	if (error instanceof WorkAdmissionError) {
		throw baseErrorConstructors.CONFLICT({
			message: error.message,
			data: {
				rejectionCode: error.rejectionCode,
				reason: error.message.replace(/^NOT_ELIGIBLE: /, ""),
			},
			cause: error,
		});
	}
	if (
		error instanceof Error &&
		error.name === "WorkControlError" &&
		"code" in error &&
		typeof error.code === "string"
	) {
		if (error.code === "NOT_FOUND") {
			throw createError(ErrorCodes.NOT_FOUND, error.message);
		}
		if (error.code === "INVALID_PRINCIPAL") {
			throw createError(ErrorCodes.UNPROCESSABLE_CONTENT, error.message);
		}
		throw createError(ErrorCodes.CONFLICT, error.message);
	}
	const cause =
		error instanceof Error && "cause" in error
			? (error as Error & { cause?: unknown }).cause
			: undefined;
	if (
		(error instanceof Error && /(?:unique|constraint)/i.test(error.message)) ||
		(cause instanceof Error && /(?:unique|constraint)/i.test(cause.message))
	) {
		throw createError(ErrorCodes.CONFLICT, "The resource changed concurrently");
	}
	throw error;
}

/**
 * Attempt writes cross both planes: the admission queries throw
 * `WorkControlError`/`WorkAdmissionError`, the attempt ledger throws
 * `WorkFactoryError`. Map the admission plane first, then the ledger.
 */
export function rethrowAttemptWriteError(error: unknown): never {
	if (
		error instanceof Error &&
		(error.name === "WorkControlError" ||
			error.name === "WorkAdmissionError" ||
			error.name === "WorkAdmissionSpecificationError")
	) {
		rethrowAdmissionError(error);
	}
	rethrowWorkItemWriteError(error);
}

export const cliLedgerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Each ledger verifies Work Item organization access before reading scoped rows",
		},
		"mcp:work.read",
	),
);
