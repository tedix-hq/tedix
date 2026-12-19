import {
	OwnedChannelAuthorizationReceiptSchema,
	WebsiteAuthorizationSchema,
	type OwnedChannelAuthorizationReceipt,
	type ResolveWorkItemAuthorizationInput,
} from "@tedix/api-contract/schemas/mcp-governance";
import {
	getOrganizationOwnedChannel,
	isOwnedChannelPublishRoute,
	listActivePublisherAttempts,
	getAuthorizationScopes,
	listVerifiedAuthorizationComments,
	matchesWebsiteAction,
	OWNED_CHANNEL_AGENT_MAX_AUTHORIZATION_MS,
	OWNED_CHANNEL_AUTHORIZATION_AUTHOR_TYPES,
	OWNED_CHANNEL_AUTHORIZATION_EVENT,
	OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
	OWNED_CHANNEL_MAX_AUTHORIZATION_MS,
	recordFromDbJson,
	verifyOwnedChannelAuthorizationProof,
} from "@tedix/db/queries/owned-channel-authorization";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { jsonRead } from "../core-store/dialect";
import { workAttempts as d1WorkAttempts } from "../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../schema/work-events";
import { workItems as d1WorkItems } from "../schema/work-items";

export interface ResolveWorkItemAuthorizationArgs {
	organizationId: string;
	subjectId: string;
	websiteCall?: ResolveWorkItemAuthorizationInput["websiteCall"];
	appSlug: string;
	toolId: string;
	args: Record<string, unknown>;
	/** API-internal HMAC key; never accepted from the MCP wire contract. */
	authorizationSigningSecret: string;
	/** Test/diagnostic clock override. The service endpoint always uses now. */
	nowIso?: string;
}

export interface ResolveWorkItemAuthorizationResult {
	approved: boolean;
	reason: string;
	workItemId: string | null;
	authorizationScopeWorkItemId: string | null;
	authorizationCommentId: string | null;
	attemptId: string | null;
	campaignKey: string | null;
	validUntil: string | null;
}

function denied(
	reason: string,
	workItemId: string | null = null,
): ResolveWorkItemAuthorizationResult {
	return {
		approved: false,
		reason,
		workItemId,
		authorizationScopeWorkItemId: null,
		authorizationCommentId: null,
		attemptId: null,
		campaignKey: null,
		validUntil: null,
	};
}

async function checkWebsiteAuthorization(
	db: DbClient,
	input: ResolveWorkItemAuthorizationArgs,
	call: NonNullable<ResolveWorkItemAuthorizationArgs["websiteCall"]>,
): Promise<ResolveWorkItemAuthorizationResult> {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workEvents = coreTable(db, d1WorkEvents);
	const workItems = coreTable(db, d1WorkItems);
	const now = input.nowIso ?? new Date().toISOString();
	const rows = await db
		.select({
			attemptId: sql<string>`${workAttempts.id}`.as("website_attempt_id"),
			workItemId: sql<string>`${workItems.id}`.as("website_work_item_id"),
			eventId: sql<string>`${workEvents.id}`.as("website_event_id"),
			authorId: workEvents.actorId,
			acceptedAt: workEvents.occurredAt,
			payload: workEvents.payload,
		})
		.from(workAttempts)
		.innerJoin(
			workItems,
			and(
				eq(workItems.id, workAttempts.workItemId),
				eq(workItems.orgId, input.organizationId),
			),
		)
		.innerJoin(
			workEvents,
			and(
				eq(workEvents.orgId, workItems.orgId),
				eq(workEvents.workItemId, workItems.id),
				eq(workEvents.id, workItems.admissionSpecRevision),
			),
		)
		.where(
			and(
				eq(workAttempts.orgId, input.organizationId),
				eq(workAttempts.executorType, "external_agent"),
				eq(workAttempts.executorId, input.subjectId),
				eq(workAttempts.executorSessionId, call.sessionId),
				isNotNull(workAttempts.admissionId),
				eq(workAttempts.runtimeState, "running"),
				gt(workAttempts.expiresAt, now),
				eq(workItems.disposition, "accepted"),
				isNull(workItems.handedInAt),
				eq(workItems.workKind, "coding"),
				eq(workEvents.eventType, "work.accepted"),
				eq(workEvents.actorType, "user"),
				eq(workEvents.occurredAt, workItems.acceptedAt),
			),
		)
		.limit(2);
	const row = rows[0];
	if (!row || rows.length !== 1) return denied("no_unique_website_attempt");
	const validUntil = Date.parse(row.acceptedAt) + 7 * 24 * 60 * 60 * 1000;
	const receipt = WebsiteAuthorizationSchema.safeParse(
		row.payload?.websiteAuthorization,
	);
	if (!receipt.success || receipt.data.site !== call.site)
		return denied("website_scope_mismatch");
	if (
		!row.authorId ||
		!Number.isFinite(validUntil) ||
		Date.parse(now) >= validUntil ||
		!(await verifyOwnedChannelAuthorizationProof(
			input.authorizationSigningSecret,
			{
				commentId: row.eventId,
				organizationId: input.organizationId,
				workItemId: row.workItemId,
				authorId: row.authorId,
				eventType: "work.accepted",
				body: JSON.stringify(receipt.data),
				createdAt: row.acceptedAt,
			},
			row.payload,
		))
	)
		return denied("no_current_website_authorization");
	if (!matchesWebsiteAction(receipt.data, call.action, input.args))
		return denied("website_argument_scope_mismatch", row.workItemId);
	return {
		approved: true,
		reason: "accepted_website_authorization",
		attemptId: row.attemptId,
		workItemId: row.workItemId,
		authorizationScopeWorkItemId: row.workItemId,
		authorizationCommentId: row.eventId,
		campaignKey: null,
		validUntil: new Date(validUntil).toISOString(),
	};
}

/**
 * Resolve the bounded owned-channel lane at the actual mutation boundary.
 *
 * This is deliberately not a durable wildcard grant. Every publish call must
 * prove all of the following from canonical D1 state in one service-bound
 * resolution: one active claim by the organization's configured publisher tedi, leaf grain, a server-attributed
 * authorization comment on that leaf or a verified ancestor campaign item,
 * strict receipt scope, and current bounded validity.
 *
 * SEPARATION OF DUTIES is the load-bearing property here, NOT the humanness of
 * the authorizer. The rule used to be "owner/admin user principal only", which
 * bought separation for free — a tedi could never be a user — at the cost of
 * making unattended publishing impossible. An accountable non-human principal
 * (a verified external agent, or a DIFFERENT tedi) now qualifies, and the
 * property is enforced directly instead of inferred: an authorization authored
 * by the very tedi that is publishing is refused below. The reviewer
 * authorizes, the author publishes, and neither can do both.
 *
 * A service principal still cannot author a receipt — it carries no
 * accountable identity — and widening `author_type` does not weaken integrity:
 * the HMAC binds commentId + workItemId + orgId + authorId + eventType + body
 * + createdAt, so a forged row is unusable without the signing key. The
 * `author_type` filter is an authority rule, not the integrity mechanism.
 */
export async function resolveWorkItemAuthorization(
	db: DbClient,
	input: ResolveWorkItemAuthorizationArgs,
): Promise<ResolveWorkItemAuthorizationResult> {
	if (input.websiteCall)
		return checkWebsiteAuthorization(db, input, input.websiteCall);
	if (
		!(await isOwnedChannelPublishRoute(
			db,
			input.organizationId,
			input.appSlug,
			input.toolId,
		))
	) {
		return denied("tool_scope_mismatch");
	}
	const ownedChannel = await getOrganizationOwnedChannel(
		db,
		input.organizationId,
	);
	if (
		!ownedChannel ||
		!ownedChannel.publisherTediId ||
		!ownedChannel.collection
	) {
		return denied("owned_channel_not_configured");
	}
	const publisherTediId = ownedChannel.publisherTediId;
	if (
		input.args.collection !== ownedChannel.collection ||
		typeof input.args.id !== "string" ||
		input.args.id.trim().length === 0 ||
		input.args.publishedAt !== undefined ||
		(input.args.locale !== undefined &&
			(typeof input.args.locale !== "string" ||
				!ownedChannel.locales.includes(input.args.locale)))
	) {
		return denied("argument_scope_mismatch");
	}
	const nowIso = input.nowIso ?? new Date().toISOString();

	const activeAttempts = await listActivePublisherAttempts(
		db,
		input,
		publisherTediId,
		nowIso,
	);
	if (activeAttempts.length === 0) return denied("no_active_tedi_leaf");
	if (activeAttempts.length !== 1) return denied("ambiguous_active_tedi_leaf");
	const activeAttempt = activeAttempts[0];
	if (!activeAttempt) return denied("no_active_tedi_leaf");
	const workItemId = activeAttempt.workItemId;
	if (!workItemId) return denied("no_active_tedi_leaf");
	const attemptId = activeAttempt.attemptId;
	if (!attemptId) return denied("no_active_tedi_attempt", workItemId);

	const authorizationScopes = await getAuthorizationScopes(
		db,
		input,
		activeAttempt,
	);
	const authorizationScopeIds = authorizationScopes.map((scope) => scope.id);
	const verifiedComments = await listVerifiedAuthorizationComments(
		db,
		input,
		authorizationScopeIds,
	);
	const nowMs = Date.parse(nowIso);
	const latestRevocationMs = verifiedComments.reduce((latest, comment) => {
		if (comment.eventType !== OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT) {
			return latest;
		}
		const occurredAt = Date.parse(comment.createdAt);
		return Number.isFinite(occurredAt) ? Math.max(latest, occurredAt) : latest;
	}, Number.NEGATIVE_INFINITY);
	for (const comment of verifiedComments) {
		if (comment.eventType === OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT)
			continue;
		let json: unknown;
		try {
			json = JSON.parse(comment.body);
		} catch {
			continue;
		}
		const parsed = OwnedChannelAuthorizationReceiptSchema.safeParse(json);
		if (!parsed.success) continue;
		if (
			parsed.data.channel !== ownedChannel.channel ||
			parsed.data.collection !== ownedChannel.collection
		) {
			continue;
		}
		if (!parsed.data.contentIds.includes(input.args.id as string)) continue;
		const authorizationScope = authorizationScopes.find(
			(scope) => scope.id === comment.workItemId,
		);
		if (!matchesCampaignScope(authorizationScope, parsed.data.campaignKey))
			continue;

		const createdAtMs = Date.parse(comment.createdAt);
		const validUntilMs = Date.parse(parsed.data.validUntil);
		if (latestRevocationMs >= createdAtMs) {
			return denied("authorization_revoked", workItemId);
		}
		// Defence in depth: re-derive the ceiling from the receipt's own author
		// type rather than trusting the write path to have applied it. A
		// non-human authorizer's grant is refused here too if it outruns the
		// agent window, so a bypassed or older write path cannot leave a
		// long-lived agent grant standing.
		const maxAuthorizationMs =
			comment.authorType === "user"
				? OWNED_CHANNEL_MAX_AUTHORIZATION_MS
				: OWNED_CHANNEL_AGENT_MAX_AUTHORIZATION_MS;
		if (
			!Number.isFinite(createdAtMs) ||
			!Number.isFinite(validUntilMs) ||
			createdAtMs > nowMs ||
			validUntilMs <= nowMs ||
			validUntilMs > createdAtMs + maxAuthorizationMs
		) {
			continue;
		}

		return checkAuthorizationSnapshot(db, input, {
			activeAttempt,
			publisherTediId,
			nowIso,
			comment,
			receipt: parsed.data,
		});
	}

	// The "_user_" in this reason (and in "active_user_receipt" above) is
	// historical: an authorization may now be authored by an accountable agent
	// too. The strings are kept verbatim because they are stable diagnostic
	// identifiers that show up in logs and denial telemetry.
	return denied("no_current_user_authorization", workItemId);
}

function matchesCampaignScope(
	authorizationScope:
		| Awaited<ReturnType<typeof getAuthorizationScopes>>[number]
		| undefined,
	campaignKey: string,
): boolean {
	if (
		!authorizationScope ||
		authorizationScope.status !== "accepted" ||
		![
			"browser",
			"coding",
			"communication",
			"design",
			"document",
			"finance",
			"incident",
			"legal",
			"operations",
			"other",
			"research",
			"stewardship",
		].includes(authorizationScope.workKind)
	) {
		return false;
	}
	const marketingCampaign = authorizationScope.metadata?.marketingCampaign;
	if (
		!marketingCampaign ||
		typeof marketingCampaign !== "object" ||
		Array.isArray(marketingCampaign) ||
		(marketingCampaign as Record<string, unknown>).key !== campaignKey
	) {
		return false;
	}
	return true;
}

async function checkAuthorizationSnapshot(
	db: DbClient,
	input: ResolveWorkItemAuthorizationArgs,
	{
		activeAttempt,
		publisherTediId,
		nowIso,
		comment,
		receipt,
	}: {
		activeAttempt: Awaited<
			ReturnType<typeof listActivePublisherAttempts>
		>[number];
		publisherTediId: string;
		nowIso: string;
		comment: Awaited<
			ReturnType<typeof listVerifiedAuthorizationComments>
		>[number];
		receipt: OwnedChannelAuthorizationReceipt;
	},
): Promise<ResolveWorkItemAuthorizationResult> {
	const { workItemId, attemptId } = activeAttempt;
	// Linearization point: all state that can invalidate the decision is
	// re-read in one database snapshot. This includes the exact signed receipt,
	// current ancestry/campaign metadata, the one active publisher leaf + attempt,
	// project state, and every same-or-later reserved revocation event.
	// Cryptographic verification happens only over rows returned by this
	// snapshot, so a revocation inserted before the query can never be missed.
	// Raw: WITH RECURSIVE lineage walk; Drizzle has no recursive CTE builder.
	const linearized = (await db.all(sql`
			/* owned-channel-linearization */
			WITH RECURSIVE lineage(id, parent_work_item_id, depth) AS (
				SELECT id, parent_work_item_id, 0
				FROM work_items
				WHERE id = ${workItemId}
					AND org_id = ${input.organizationId}
				UNION ALL
				SELECT parent.id, parent.parent_work_item_id, lineage.depth + 1
				FROM work_items AS parent
				INNER JOIN lineage ON parent.id = lineage.parent_work_item_id
				WHERE parent.org_id = ${input.organizationId}
					AND parent.project_id = ${activeAttempt.projectId}
					AND lineage.depth < 5
			)
			SELECT
				receipt.id AS "authorizationId",
				receipt.work_item_id AS "authorizationWorkItemId",
				receipt.actor_id AS "authorizationAuthorId",
				${jsonRead(db, sql`receipt.payload`, ["body"])} AS "authorizationBody",
				receipt.event_type AS "authorizationEventType",
				receipt.payload AS "authorizationMetadata",
				receipt.occurred_at AS "authorizationCreatedAt",
				revocation.id AS "revocationId",
				revocation.work_item_id AS "revocationWorkItemId",
				revocation.actor_id AS "revocationAuthorId",
				${jsonRead(db, sql`revocation.payload`, ["body"])} AS "revocationBody",
				revocation.event_type AS "revocationEventType",
				revocation.payload AS "revocationMetadata",
				revocation.occurred_at AS "revocationCreatedAt"
			FROM work_items AS leaf
			INNER JOIN projects AS project
				ON project.id = leaf.project_id
				AND project.org_id = ${input.organizationId}
				AND project.status = 'active'
			INNER JOIN tedis AS publisher
				ON publisher.id = leaf.accountable_owner_id
				AND publisher.organization_id = ${input.organizationId}
				AND publisher.id = ${publisherTediId}
				AND publisher.status = 'active'
			INNER JOIN work_attempts AS attempt
				ON attempt.id = ${attemptId}
				AND attempt.work_item_id = leaf.id
				AND attempt.org_id = ${input.organizationId}
				AND attempt.executor_type = 'tedi'
				AND attempt.executor_id = ${input.subjectId}
				AND attempt.runtime_state IN ('queued', 'running', 'waiting', 'retrying')
				AND (attempt.expires_at IS NULL OR attempt.expires_at > ${nowIso})
			INNER JOIN work_events AS receipt
				ON receipt.id = ${comment.id}
				AND receipt.work_item_id = ${comment.workItemId}
				AND receipt.org_id = ${input.organizationId}
				AND receipt.actor_type = ${comment.authorType}
				AND receipt.actor_id = ${comment.authorId}
				AND receipt.event_type = ${OWNED_CHANNEL_AUTHORIZATION_EVENT}
				AND ${jsonRead(db, sql`receipt.payload`, ["body"])} = ${comment.body}
				AND receipt.occurred_at = ${comment.createdAt}
			INNER JOIN lineage AS authorization_lineage
				ON authorization_lineage.id = receipt.work_item_id
			INNER JOIN work_items AS authorization_scope
				ON authorization_scope.id = receipt.work_item_id
				AND authorization_scope.org_id = ${input.organizationId}
				AND authorization_scope.project_id = leaf.project_id
				AND authorization_scope.disposition = 'accepted'
				AND ${jsonRead(db, sql`authorization_scope.metadata`, ["marketingCampaign", "key"])} = ${receipt.campaignKey}
			LEFT JOIN work_events AS revocation
				ON revocation.org_id = ${input.organizationId}
				AND revocation.work_item_id IN (SELECT id FROM lineage)
				AND revocation.actor_type IN (${sql.join(
					OWNED_CHANNEL_AUTHORIZATION_AUTHOR_TYPES.map(
						(authorType) => sql`${authorType}`,
					),
					sql`, `,
				)})
				AND revocation.actor_id IS NOT NULL
				AND revocation.event_type = ${OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT}
				AND revocation.occurred_at >= receipt.occurred_at
			WHERE leaf.id = ${workItemId}
				AND leaf.org_id = ${input.organizationId}
				AND leaf.accountable_owner_id = ${input.subjectId}
				AND leaf.accountable_owner_type = 'tedi'
				AND leaf.accountable_owner_id = ${input.subjectId}
				AND leaf.disposition = 'accepted'
				AND NOT EXISTS (
					SELECT 1
					FROM work_items AS child
					WHERE child.org_id = ${input.organizationId}
						AND child.parent_work_item_id = leaf.id
						AND child.disposition NOT IN ('completed', 'cancelled')
				)
				AND NOT EXISTS (
					SELECT 1
					FROM work_items AS other_leaf
					INNER JOIN projects AS other_project
						ON other_project.id = other_leaf.project_id
						AND other_project.org_id = ${input.organizationId}
						AND other_project.status = 'active'
					INNER JOIN work_attempts AS other_attempt
						ON other_attempt.work_item_id = other_leaf.id
						AND other_attempt.org_id = ${input.organizationId}
						AND other_attempt.executor_type = 'tedi'
						AND other_attempt.executor_id = ${input.subjectId}
						AND other_attempt.runtime_state IN ('queued', 'running', 'waiting', 'retrying')
						AND (
							other_attempt.expires_at IS NULL
							OR other_attempt.expires_at > ${nowIso}
						)
					WHERE other_leaf.id <> leaf.id
						AND other_leaf.org_id = ${input.organizationId}
						AND other_leaf.accountable_owner_id = ${input.subjectId}
						AND other_leaf.accountable_owner_type = 'tedi'
						AND other_leaf.accountable_owner_id = ${input.subjectId}
						AND other_leaf.disposition = 'accepted'
						AND NOT EXISTS (
							SELECT 1
							FROM work_items AS other_child
							WHERE other_child.org_id = ${input.organizationId}
								AND other_child.parent_work_item_id = other_leaf.id
								AND other_child.disposition NOT IN ('completed', 'cancelled')
						)
				)
		`)) as Array<{
		authorizationId: string;
		authorizationWorkItemId: string;
		authorizationAuthorId: string;
		authorizationBody: string;
		authorizationEventType: string;
		authorizationMetadata: unknown;
		authorizationCreatedAt: string;
		revocationId: string | null;
		revocationWorkItemId: string | null;
		revocationAuthorId: string | null;
		revocationBody: string | null;
		revocationEventType: string | null;
		revocationMetadata: unknown;
		revocationCreatedAt: string | null;
	}>;
	const current = linearized[0];
	if (!current) {
		return denied("attempt_no_longer_active", workItemId);
	}
	const currentAuthorizationValid = await verifyOwnedChannelAuthorizationProof(
		input.authorizationSigningSecret,
		{
			commentId: current.authorizationId,
			workItemId: current.authorizationWorkItemId,
			organizationId: input.organizationId,
			authorId: current.authorizationAuthorId,
			eventType: OWNED_CHANNEL_AUTHORIZATION_EVENT,
			body: current.authorizationBody,
			createdAt: current.authorizationCreatedAt,
		},
		recordFromDbJson(current.authorizationMetadata),
	);
	if (!currentAuthorizationValid) {
		return denied("authorization_changed", workItemId);
	}
	for (const row of linearized) {
		if (
			!row.revocationId ||
			!row.revocationWorkItemId ||
			!row.revocationAuthorId ||
			!row.revocationBody ||
			!row.revocationCreatedAt
		) {
			continue;
		}
		const validRevocation = await verifyOwnedChannelAuthorizationProof(
			input.authorizationSigningSecret,
			{
				commentId: row.revocationId,
				workItemId: row.revocationWorkItemId,
				organizationId: input.organizationId,
				authorId: row.revocationAuthorId,
				eventType: OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
				body: row.revocationBody,
				createdAt: row.revocationCreatedAt,
			},
			recordFromDbJson(row.revocationMetadata),
		);
		if (validRevocation) {
			return denied("authorization_revoked", workItemId);
		}
	}

	return {
		approved: true,
		reason: "active_user_receipt",
		workItemId,
		authorizationScopeWorkItemId: comment.workItemId,
		authorizationCommentId: comment.id,
		attemptId,
		campaignKey: receipt.campaignKey,
		validUntil: receipt.validUntil,
	};
}
