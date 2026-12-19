/**
 * Deliver a claimed credit notice as a Deck card. The card id derives from the
 * delivery id, so a retry after a lost "sent" mark finds the card instead of
 * adding another.
 */

import {
	CREDIT_NOTICE_LINK_LABEL,
	CREDIT_NOTICE_PATH,
	creditNoticeCopy,
	memberCreditNoticeCopy,
} from "@tedix/api-contract/utils/credit-notice-copy";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import { projects as schemaProjects } from "../../schema/projects";
import {
	createWorkInteraction,
	getWorkInteraction,
} from "../work-items/interactions";
import type { ClaimedCreditNoticeDelivery } from "./credit-notice-deliveries";

/** `metadata.schema` of the credit notice Deck card. */
export const CREDIT_NOTICE_CARD_SCHEMA = "tedix.credit-notice.v1";

/** A UUID-shaped id derived from the delivery id, stable across retries. */
export async function creditNoticeCardId(deliveryId: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(deliveryId),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The organization's oldest active project; a Deck card needs one. */
export async function noticeProjectId(
	db: DbQueryClient,
	organizationId: string,
): Promise<string | null> {
	const projects = coreTable(db, schemaProjects);
	const [project] = await db
		.select({ id: projects.id })
		.from(projects)
		.where(
			and(
				eq(projects.orgId, organizationId),
				eq(projects.status, "active"),
				// The private agent-review project is not a place for owner notices.
				sql`${jsonRead(db, projects.metadata, ["agentReviewTriage"])} IS NULL`,
			),
		)
		.orderBy(asc(projects.createdAt), asc(projects.id))
		.limit(1);
	return project?.id ?? null;
}

/**
 * Put the notice on the admin's Deck. Returns the card id; an existing card
 * with the same id counts as delivered.
 */
export async function deliverCreditNoticeDeckCard(
	db: DbQueryClient,
	input: { delivery: ClaimedCreditNoticeDelivery; now: string },
): Promise<string> {
	const { delivery } = input;
	const id = await creditNoticeCardId(delivery.id);
	const existing = await getWorkInteraction(db, {
		orgId: delivery.organizationId,
		interactionId: id,
	});
	if (existing) return id;
	const projectId = await noticeProjectId(db, delivery.organizationId);
	if (!projectId) throw new Error("no_work_context: no active project");
	const isMemberNotice = delivery.subjectKey !== "";
	const copy = isMemberNotice
		? memberCreditNoticeCopy({
				threshold: delivery.threshold,
				memberName: delivery.memberLabel,
				recipientIsSubject: delivery.recipientIsSubject,
				organizationName: delivery.organizationName,
			})
		: creditNoticeCopy({
				threshold: delivery.threshold,
				organizationName: delivery.organizationName,
			});
	const link = `[${CREDIT_NOTICE_LINK_LABEL}](${CREDIT_NOTICE_PATH})`;
	const recommendation = isMemberNotice
		? delivery.recipientIsSubject
			? "An admin can top you up or raise your cap for the rest of the month."
			: `Open ${link} to top ${delivery.memberLabel ?? "the member"} up or raise their cap.`
		: `Open ${link} to buy a credit pack or turn on pay-as-you-go.`;
	const decision = DecisionEnvelopeSchema.parse({
		version: 1,
		kind: "decision",
		classId: isMemberNotice
			? "billing.member_credit_notice"
			: "billing.credit_notice",
		proposal: copy.subject,
		whyNow: copy.story,
		recommendation,
		preview: {
			body: `Nothing is bought or changed from this card. You choose in ${CREDIT_NOTICE_LINK_LABEL}.`,
		},
		reversibility: "two_way",
		// An owner's spending choice: it belongs on the Deck, not the Feed.
		tasteOrStrategy: true,
		protectedEffects: [],
		blastRadius: isMemberNotice
			? `Work by ${delivery.memberLabel ?? "the capped member"}`
			: "Tedis and tool runs in your organization",
		confidence: null,
		costOfWaiting:
			delivery.threshold === 100
				? isMemberNotice
					? "Work the member starts stays paused until the month resets or an admin tops them up."
					: "Tedis and tool runs stay paused until the month resets."
				: isMemberNotice
					? "At 100%, work the member starts pauses until the month resets or an admin tops them up."
					: "At 100%, tedis and tool runs pause until the month resets.",
		reasoning: copy.story,
		informational: true,
		options: [
			{
				id: "seen",
				label: "Got it",
				intent: "approve",
				consequence: "Closes this card. Nothing is bought or changed.",
				cost: "None",
			},
			{
				id: "later",
				label: "Later",
				intent: "later",
				consequence: "Keeps this card open.",
				cost: "None",
			},
		],
	});
	try {
		await createWorkInteraction(db, {
			id,
			orgId: delivery.organizationId,
			projectId,
			kind: "question",
			subject: copy.subject,
			prompt: `${copy.story}\n\n${link}`,
			creator: { type: "system", id: "tedix" },
			targetType: "user",
			targetId: delivery.recipientUserId,
			expiresAt: delivery.periodEnd,
			metadata: {
				schema: CREDIT_NOTICE_CARD_SCHEMA,
				threshold: delivery.threshold,
				periodStart: delivery.periodStart,
				subjectKey: delivery.subjectKey || null,
				deliveryId: delivery.id,
				triage: { status: "ok", urgency: "now" },
				decisionDeck: decision,
			},
			now: input.now,
		});
	} catch (error) {
		if (
			!(await getWorkInteraction(db, {
				orgId: delivery.organizationId,
				interactionId: id,
			}))
		)
			throw error;
	}
	return id;
}
