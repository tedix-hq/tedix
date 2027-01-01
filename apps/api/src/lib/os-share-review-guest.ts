import {
	OsGuestReviewBatchSchema,
	OsGuestReviewCommentSchema,
	OsGuestReviewSessionSchema,
	OsReviewFeedbackSchema,
} from "@tedix/api-contract/schemas/os-share-reviews";
import type { DbQueryClient } from "@tedix/db/query-client";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import {
	listOsReviewFeedback,
	saveOsReviewFeedback,
} from "@tedix/db/queries/os-review-batches";
import { touchOsShareSession } from "@tedix/db/queries/os-share-guests";
import { getOsShareLinkById } from "@tedix/db/queries/os-shares";
import {
	guestReviewBatch,
	isActive,
	isGuestReviewLink,
} from "./os-share-guest-access";
import { hashOsShareToken } from "./os-share-redemption";

const headers = {
	"Cache-Control": "private, no-store",
	"X-Robots-Tag": "noindex",
};
const unavailable = () => new Response(null, { status: 404, headers });

async function recipient(
	db: DbQueryClient,
	hostTenantId: string | null,
	token: string,
) {
	if (!hostTenantId) return null;
	const now = new Date().toISOString();
	const sessionHash = await hashOsShareToken(token);
	const session = await touchOsShareSession(db, sessionHash, now);
	if (!session) return null;
	const link = await getOsShareLinkById(db, session.shareLinkId);
	if (!link || !isActive(link, now) || !isGuestReviewLink(link)) return null;
	const org = await getOrganizationProfile(db, link.organizationId);
	if (!org || (hostTenantId !== org.id && hostTenantId !== org.descopeTenantId))
		return null;
	const batch = await guestReviewBatch(db, link);
	if (!batch) return null;
	return {
		link,
		session,
		sessionHash,
		batch,
		reviewerId: `guest:${session.id}`,
	};
}

function feedbackWire(row: Parameters<typeof OsReviewFeedbackSchema.parse>[0]) {
	return { ...OsReviewFeedbackSchema.parse(row), reviewerId: "guest" };
}

export async function handleGuestReviewRead(
	db: DbQueryClient,
	hostTenantId: string | null,
	body: unknown,
) {
	const input = OsGuestReviewSessionSchema.safeParse(body);
	if (!input.success) return unavailable();
	const state = await recipient(db, hostTenantId, input.data.sessionToken);
	if (!state) return unavailable();
	return Response.json(
		{
			batch: OsGuestReviewBatchSchema.parse({
				...state.batch,
				cards: JSON.parse(state.batch.cards),
			}),
			feedback: (
				await listOsReviewFeedback(
					db,
					state.link.organizationId,
					state.batch.id,
					state.reviewerId,
				)
			).map(feedbackWire),
			preview: state.session.preview,
		},
		{ headers },
	);
}

export async function handleGuestReviewComment(
	db: DbQueryClient,
	hostTenantId: string | null,
	body: unknown,
) {
	const input = OsGuestReviewCommentSchema.safeParse(body);
	if (!input.success) return new Response(null, { status: 400, headers });
	const { sessionToken, batchId, cardId, expectedRevision, comment } =
		input.data;
	const state = await recipient(db, hostTenantId, sessionToken);
	if (!state || state.session.preview) return unavailable();
	if (state.batch.id !== batchId)
		return Response.json(
			{ code: "CONFLICT", message: "A newer review round is available." },
			{ status: 409, headers },
		);
	const cards = OsGuestReviewBatchSchema.shape.cards.parse(
		JSON.parse(state.batch.cards),
	);
	if (!cards.some((card) => card.id === cardId)) return unavailable();
	const feedback = await saveOsReviewFeedback(db, {
		organizationId: state.link.organizationId,
		access: {
			kind: "guest",
			shareId: state.link.id,
			sessionHash: state.sessionHash,
			sessionId: state.session.id,
		},
		reviewerId: state.reviewerId,
		batchId,
		cardId,
		expectedRevision,
		decision: "needs_checking",
		editedReply: "",
		reason: comment,
		now: new Date().toISOString(),
	});
	if (!feedback)
		return Response.json(
			{ code: "CONFLICT", message: "Feedback changed or sharing ended." },
			{ status: 409, headers },
		);
	return Response.json({ feedback: feedbackWire(feedback) }, { headers });
}
