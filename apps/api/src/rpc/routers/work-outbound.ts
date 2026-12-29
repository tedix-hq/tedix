import { implement } from "@orpc/server";
import { outboundContract } from "@tedix/api-contract/contracts/outbound";
import {
	OUTBOUND_SCHEMA,
	OutboundSentExamplesSchema,
	chooseOutboundReviewer,
	summarizeOutboundStyle,
} from "@tedix/api-contract/schemas/outbound";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import {
	listOutbound,
	outboundApprovalHistory,
} from "@tedix/db/queries/work-items/outbound";
import {
	getOutboundPolicy,
	putOutboundPolicy,
} from "@tedix/db/queries/work-items/outbound-policy";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import {
	getUserConfig,
	upsertUserConfig,
} from "@tedix/db/queries/user-configs";
import { requireOwnerAdminWorkItemAuthor } from "./work-items/access-guards";
import { requireOrgId } from "../org-scope";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import {
	AUTHZ,
	withAuthorization,
	withQuotedReadsWithheld,
} from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { readDecisionLearning } from "../../services/decision-learning";
import { observedLearningActor } from "../../services/learning-interaction-recorder";
import {
	outboundGmailCredential,
	readSentStyleExamples,
} from "../../services/outbound-gmail";
import { actOnOutboundDraft } from "./work-outbound-decision";
import {
	checkOutboundOutcome,
	listOutboundAccounts,
} from "./work-outbound-delivery";
import {
	activeReviewer,
	dispatchReview,
	human,
	item,
	record,
	recordWithCard,
	save,
} from "./work-outbound-records";

const os = implement(outboundContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(withQuotedReadsWithheld);
const read = os.use(AUTHZ.messagingRead);
const write = os.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Outbound mutations verify the active author, configured reviewer or addressed human; queries are organization scoped",
		},
		"mcp:work.write",
	),
);

export const outboundRouter = os.router({
	accounts: read.accounts.handler(({ context, input }) =>
		listOutboundAccounts(context, input.from),
	),
	get: read.get.handler(({ input, context }) =>
		record(context, input.workItemId),
	),
	checkOutcome: read.checkOutcome.handler(({ input, context }) =>
		checkOutboundOutcome(context, input.workItemId),
	),
	list: read.list.handler(({ input, context }) =>
		listOutbound(
			context.db,
			requireOrgId(context),
			input.projectId,
			input.limit,
		),
	),
	policy: read.policy.handler(({ context }) =>
		getOutboundPolicy(context.db, requireOrgId(context)),
	),
	configure: write.configure.handler(async ({ input, context }) => {
		await requireOwnerAdminWorkItemAuthor(
			context,
			requireOrgId(context),
			"Outbound reviewer configuration",
		);
		const orgId = requireOrgId(context);
		for (const route of input.routes)
			await activeReviewer(context, route.reviewerTediId);
		const previous = await getOutboundPolicy(context.db, orgId);
		await putOutboundPolicy(context.db, orgId, input);
		const actor = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: orgId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "outbound.policy.updated",
			resourceType: "organization",
			resourceId: orgId,
			metadata: {
				...actor.actorMetadata,
				before: {
					routes: previous.routes,
					reviewTimeoutMinutes: previous.reviewTimeoutMinutes ?? null,
					emailDraftTtlMinutes: previous.emailDraftTtlMinutes ?? null,
				},
				after: {
					routes: input.routes,
					reviewTimeoutMinutes: input.reviewTimeoutMinutes ?? null,
					emailDraftTtlMinutes: input.emailDraftTtlMinutes ?? null,
				},
			},
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});
		return input;
	}),
	submit: write.submit.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		const row = await item(context, input.workItemId);
		if (row.version !== input.expectedVersion || row.metadata?.outbound)
			throw createError(
				ErrorCodes.CONFLICT,
				"Work already has a draft or changed; use the existing outbound card",
			);
		if (["completed", "cancelled"].includes(row.disposition))
			throw createError(
				ErrorCodes.CONFLICT,
				"Terminal Work cannot receive outbound drafts",
			);
		const owner = await getMemberByCanonicalUserId(
			context.db,
			orgId,
			input.ownerUserId,
		);
		if (owner?.status !== "active")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Outbound owner must be an active organization member",
			);
		const policy = await getOutboundPolicy(context.db, orgId);
		const reviewerTediId = chooseOutboundReviewer(policy, input.draft);
		if (!reviewerTediId)
			throw createError(
				ErrorCodes.CONFLICT,
				"Configure a reviewer for this channel and topic first",
			);
		await activeReviewer(context, reviewerTediId);
		if (actor.type === "tedi" && actor.id === reviewerTediId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An outbound author needs a different reviewer",
			);
		let stageExpiresAt =
			input.draft.channel === "email"
				? new Date(
						Date.now() + (policy.emailDraftTtlMinutes ?? 1440) * 60_000,
					).toISOString()
				: undefined;
		let interactionId = input.interactionId;
		if (interactionId) {
			const request = await getWorkInteraction(context.db, {
				orgId,
				interactionId,
			});
			if (
				!request ||
				request.workItemId !== row.id ||
				!["question", "input"].includes(request.kind) ||
				request.status !== "open" ||
				request.targetType !== "user" ||
				request.targetId !== input.ownerUserId ||
				request.metadata.schema === OUTBOUND_SCHEMA
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"Choose the existing open request addressed to this owner on this Work",
				);
			if (
				stageExpiresAt &&
				request.expiresAt &&
				request.expiresAt < stageExpiresAt
			)
				stageExpiresAt = request.expiresAt;
		} else {
			interactionId = crypto.randomUUID();
		}
		const current = await save(
			context,
			{ workItemId: row.id, version: row.version },
			{
				schema: OUTBOUND_SCHEMA,
				draft: input.draft,
				draftRevision: 1,
				author: {
					type: actor.type,
					id: actor.id,
					...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
				},
				ownerUserId: input.ownerUserId,
				reviewerTediId,
				interactionId,
				stageExpiresAt,
				status: "reviewing",
				review: null,
			},
			"submitted",
			undefined,
			!input.interactionId,
		);
		await dispatchReview(context, current);
		return current;
	}),
	review: write.review.handler(async ({ input, context }) => {
		const actor = await verifiedActiveWorkActor(context, requireOrgId(context));
		const current = await record(context, input.workItemId);
		const state = current.outbound;
		if (
			actor.type !== "tedi" ||
			actor.id !== state.reviewerTediId ||
			(state.author.type === "tedi" && state.author.id === actor.id)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the configured independent reviewer tedi may review this draft",
			);
		await activeReviewer(context, actor.id);
		if (
			current.version !== input.expectedVersion ||
			input.review.draftRevision !== state.draftRevision ||
			!(
				["reviewing", "feedback"].includes(state.status) ||
				(state.status === "waiting_on_you" && state.reviewTimedOutAt)
			)
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Review the current draft revision",
			);
		const edited =
			input.review.editedBody && input.review.editedBody !== state.draft.body;
		const next = await save(
			context,
			current,
			{
				...state,
				draft: edited
					? { ...state.draft, body: input.review.editedBody! }
					: state.draft,
				draftRevision: state.draftRevision + (edited ? 1 : 0),
				status: edited ? "reviewing" : "waiting_on_you",
				reviewTimedOutAt: undefined,
				review: edited
					? null
					: {
							...input.review,
							reviewerTediId: actor.id,
							reviewedAt: new Date().toISOString(),
						},
			},
			"reviewed",
			undefined,
			false,
			{ summary: input.review.notes },
		);
		if (edited)
			await dispatchReview(
				context,
				next,
				"Review your proposed edits as the current draft.",
			);
		return next;
	}),
	requestReview: write.requestReview.handler(async ({ input, context }) => {
		const actor = await verifiedActiveWorkActor(context, requireOrgId(context));
		const { current, card, disposition } = await recordWithCard(
			context,
			input.workItemId,
		);
		if (
			["completed", "cancelled"].includes(disposition) ||
			current.version !== input.expectedVersion ||
			!["reviewing", "feedback", "waiting_on_you"].includes(
				current.outbound.status,
			)
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Only a current pending draft can be dispatched",
			);
		if (
			![
				current.outbound.ownerUserId,
				current.outbound.author.id,
				current.outbound.reviewerTediId,
			].includes(actor.id)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only this draft's author, owner or reviewer can request its review",
			);
		const state = current.outbound;
		// Replace only a prematurely expired generated card. saveOutbound still
		// fences the original deadline and Work version, including concurrent retries.
		const replace =
			card?.status === "expired" &&
			card.workItemId === current.workItemId &&
			card.targetType === "user" &&
			card.targetId === state.ownerUserId &&
			card.metadata.schema === OUTBOUND_SCHEMA &&
			card.metadata.decisionSources === undefined &&
			card.metadata.decisionDeck === undefined &&
			!!state.stageExpiresAt &&
			Date.parse(state.stageExpiresAt) > Date.now();
		// Dispatch keys use the Work version; a failed run must not absorb retries.
		const next = await save(
			context,
			current,
			{
				...state,
				status: "reviewing",
				review: null,
				interactionId: replace ? crypto.randomUUID() : state.interactionId,
			},
			"review_requested",
			undefined,
			replace,
		);
		await dispatchReview(context, next);
		return next;
	}),
	act: write.act.handler(({ input, context }) =>
		actOnOutboundDraft(context, input),
	),
	importSentStyle: write.importSentStyle.handler(async ({ input, context }) => {
		const actor = await human(context);
		const policy = await getOutboundPolicy(context.db, requireOrgId(context));
		if (!policy.gmailProviderId)
			throw createError(ErrorCodes.CONFLICT, "Configure Gmail first");
		const token = await outboundGmailCredential(
			context,
			policy.gmailProviderId,
			input.connectionInstanceId,
			"read",
		);
		const samples = await readSentStyleExamples(token);
		await upsertUserConfig(context.db, {
			userId: actor.id,
			namespace: "outbound-style",
			key: requireOrgId(context),
			value: { samples },
		});
		return { imported: samples.length };
	}),
	profile: read.profile.handler(async ({ context }) => {
		const actor = await human(context);
		const history = await outboundApprovalHistory(
			context.db,
			requireOrgId(context),
			actor.id,
		);
		const approvals = history.map((row) => ({
			id: row.id,
			action: String(row.metadata.action),
			before: String(row.metadata.before ?? ""),
			after: String(row.metadata.after ?? row.body),
			feedback:
				typeof row.metadata.feedback === "string"
					? row.metadata.feedback
					: null,
			at: row.at,
		}));
		const sent = OutboundSentExamplesSchema.safeParse(
			(
				await getUserConfig(context.db, {
					userId: actor.id,
					namespace: "outbound-style",
					key: requireOrgId(context),
				})
			)?.value,
		);
		const learning = await readDecisionLearning(
			context.db,
			requireOrgId(context),
			observedLearningActor(context).actorId,
		);
		return {
			approvals,
			decisionCount: learning.receipts.length,
			approvalCount: history[0]?.totalCount ?? 0,
			preferences: learning.preferences.map((p) => p.sentence),
			sentExamples: sent.success ? sent.data.samples.length : 0,
			sentStyleHints: sent.success
				? summarizeOutboundStyle(sent.data.samples)
				: [],
			lessons: [
				...approvals.map(
					(approval) =>
						approval.feedback ??
						(approval.before === approval.after
							? "You approved this draft as written; its phrasing is a positive style example."
							: "Your edits replaced the proposed wording; use the final text as the style example."),
				),
			],
		};
	}),
});
