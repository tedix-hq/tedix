/** A named client's comments and approval on the files of a client share. */

import {
	OsClientShareRespondSchema,
	OsClientShareResponseSchema,
} from "@tedix/api-contract/schemas/os-share-reviews";
import { OsGuestReviewSessionSchema } from "@tedix/api-contract/schemas/os-share-reviews";
import type { DbQueryClient } from "@tedix/db/query-client";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import {
	listOsClientShareResponses,
	saveOsClientShareResponse,
} from "@tedix/db/queries/os-client-share-responses";
import { touchOsShareSession } from "@tedix/db/queries/os-share-guests";
import { getOsShareLinkById } from "@tedix/db/queries/os-shares";
import { announceOutputComments } from "../services/os-output-comments";
import { clientSharePlan, readGrantedClientShareFile } from "./os-client-share";
import { isActive, recipientMayOpen } from "./os-share-guest-access";
import { hashOsShareToken } from "./os-share-redemption";

const headers = {
	"Cache-Control": "private, no-store",
	"X-Robots-Tag": "noindex",
};
const unavailable = () => new Response(null, { status: 404, headers });
const conflict = (message: string) =>
	Response.json({ code: "CONFLICT", message }, { status: 409, headers });

/** The client behind a live session of a client share, rechecked on every call. */
async function client(
	db: DbQueryClient,
	hostTenantId: string | null,
	token: string,
) {
	if (!hostTenantId) return null;
	const now = new Date().toISOString();
	const sessionHash = await hashOsShareToken(token);
	const session = await touchOsShareSession(db, sessionHash, now);
	if (!session?.verifiedEmail) return null;
	const link = await getOsShareLinkById(db, session.shareLinkId);
	if (!link || !isActive(link, now) || !clientSharePlan(link)) return null;
	const org = await getOrganizationProfile(db, link.organizationId);
	if (!org || (hostTenantId !== org.id && hostTenantId !== org.descopeTenantId))
		return null;
	if (
		!(await recipientMayOpen(
			db,
			link,
			undefined,
			undefined,
			session.verifiedEmail,
		))
	)
		return null;
	return { link, session, sessionHash, email: session.verifiedEmail, now };
}

/** Only the client's own answers: never the team's comments on the file. */
export async function handleClientShareResponses(
	db: DbQueryClient,
	hostTenantId: string | null,
	body: unknown,
) {
	const input = OsGuestReviewSessionSchema.safeParse(body);
	if (!input.success) return unavailable();
	const state = await client(db, hostTenantId, input.data.sessionToken);
	if (!state) return unavailable();
	const responses = await listOsClientShareResponses(db, {
		organizationId: state.link.organizationId,
		shareLinkIds: [state.link.id],
		email: state.email,
	});
	return Response.json(
		{
			responses: responses.map((row) => OsClientShareResponseSchema.parse(row)),
			preview: state.session.preview,
		},
		{ headers },
	);
}

export async function handleClientShareRespond(
	db: DbQueryClient,
	hostTenantId: string | null,
	body: unknown,
	waitUntil?: (work: Promise<unknown>) => void,
) {
	const input = OsClientShareRespondSchema.safeParse(body);
	if (!input.success) return new Response(null, { status: 400, headers });
	const { sessionToken, outputId, revisionId, ...answer } = input.data;
	const state = await client(db, hostTenantId, sessionToken);
	if (!state || state.session.preview) return unavailable();
	// An answer is for the version on screen. A file that changed since, or was
	// never part of this share, cannot be commented on or approved.
	const shared = await readGrantedClientShareFile(db, state.link, outputId);
	if (!shared) return unavailable();
	if (shared.revision.id !== revisionId)
		return conflict("This draft changed. Ask for a new link.");
	const saved = await saveOsClientShareResponse(db, {
		organizationId: state.link.organizationId,
		shareLinkId: state.link.id,
		outputId,
		revisionId,
		title: shared.title,
		createdById: state.link.createdById,
		email: state.email,
		sessionHash: state.sessionHash,
		...answer,
		now: state.now,
	});
	if (!saved) return conflict("Your answer changed or sharing ended.");
	announceOutputComments(db, shared.output, waitUntil);
	return Response.json(
		{
			response: OsClientShareResponseSchema.parse({
				outputId,
				revisionId,
				email: state.email,
				approved: saved.decision === "ready",
				comment: saved.reason,
				revision: saved.revision,
				updatedAt: saved.updatedAt,
			}),
		},
		{ headers },
	);
}
