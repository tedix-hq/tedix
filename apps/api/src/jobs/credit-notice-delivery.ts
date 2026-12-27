/**
 * Tell organization admins when monthly credits reach 80% or 100%: a Deck
 * card and an email per admin, once per notice and period.
 *
 * Runs on the 15-minute billing tick. Planning, the outbox and the Deck card live
 * in @tedix/db/queries/billing/credit-notice-*; this module only sends.
 * A row is marked sent right after its send, so a retry never repeats a
 * delivery already recorded. If the worker stops, or the sent mark fails,
 * between an email send and its mark, the row is not marked failed; its lease
 * lapses and that one email can go out again. A Deck card cannot, because its
 * id is fixed.
 */

import {
	CREDIT_NOTICE_LINK_LABEL,
	CREDIT_NOTICE_PATH,
	creditNoticeCopy,
	memberCreditNoticeCopy,
} from "@tedix/api-contract/utils/credit-notice-copy";
import type { DbQueryClient } from "@tedix/db/query-client";
import { deliverCreditNoticeDeckCard } from "@tedix/db/queries/billing/credit-notice-deck-card";
import {
	type ClaimedCreditNoticeDelivery,
	claimCreditNoticeDeliveries,
	markCreditNoticeDeliveryFailed,
	markCreditNoticeDeliverySent,
} from "@tedix/db/queries/billing/credit-notice-deliveries";
import { planCreditNoticeDeliveries } from "@tedix/db/queries/billing/credit-notice-delivery-plan";
import { sendTransactionalEmail } from "../lib/email";

const BATCH_SIZE = 100;
const LEASE_MS = 5 * 60 * 1_000;

export interface CreditNoticeDeliveryEnv {
	EMAIL?: SendEmail;
	OS_URL?: string;
	SHARE_EMAIL_FROM?: string;
}

export interface CreditNoticeDeliveryResult {
	planned: number;
	queued: number;
	expired: number;
	claimed: number;
	sent: number;
	failed: number;
}

/** Plain-text email: the story, then the link to Settings › Billing › Usage. */
function creditNoticeEmail(
	delivery: Pick<
		ClaimedCreditNoticeDelivery,
		| "threshold"
		| "organizationName"
		| "accountStatus"
		| "includedCredits"
		| "payAsYouGoLimitMicros"
		| "subjectKey"
		| "memberLabel"
		| "recipientIsSubject"
	>,
	osUrl: string,
): { subject: string; text: string } {
	const copy =
		delivery.subjectKey === ""
			? creditNoticeCopy({
					threshold: delivery.threshold,
					organizationName: delivery.organizationName,
					status: delivery.accountStatus,
					includedCredits: delivery.includedCredits,
					payAsYouGoLimitMicros: delivery.payAsYouGoLimitMicros,
				})
			: memberCreditNoticeCopy({
					threshold: delivery.threshold,
					memberName: delivery.memberLabel,
					recipientIsSubject: delivery.recipientIsSubject,
					organizationName: delivery.organizationName,
				});
	const url = new URL(CREDIT_NOTICE_PATH, osUrl).toString();
	return {
		subject: copy.subject,
		text: `${copy.story}\n\nOpen ${CREDIT_NOTICE_LINK_LABEL}: ${url}`,
	};
}

function retryAt(attemptCount: number, nowMs: number): string {
	const delayMs = Math.min(
		6 * 60 * 60 * 1_000,
		60_000 * 2 ** Math.min(attemptCount, 10),
	);
	return new Date(nowMs + delayMs).toISOString();
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function deliver(
	env: CreditNoticeDeliveryEnv,
	db: DbQueryClient,
	row: ClaimedCreditNoticeDelivery,
	now: string,
): Promise<string | null> {
	if (row.channel === "deck")
		return deliverCreditNoticeDeckCard(db, { delivery: row, now });
	const osUrl = env.OS_URL?.trim();
	const sender = env.SHARE_EMAIL_FROM?.trim();
	if (!osUrl || !sender)
		throw new Error("OS_URL and SHARE_EMAIL_FROM must be configured");
	const email = creditNoticeEmail(row, osUrl);
	const result = await sendTransactionalEmail(env, {
		from: { email: sender, name: "Tedix Billing" },
		to: [{ email: row.recipientEmail }],
		subject: email.subject,
		text: email.text,
	});
	if (!result.sent) throw new Error(result.reason);
	return result.messageId ?? null;
}

export async function deliverCreditNotices(
	env: CreditNoticeDeliveryEnv,
	db: DbQueryClient,
	nowMs = Date.now(),
): Promise<CreditNoticeDeliveryResult> {
	const now = new Date(nowMs).toISOString();
	const plan = await planCreditNoticeDeliveries(db, { now });
	const { claimed, expired } = await claimCreditNoticeDeliveries(db, {
		now,
		leaseExpiresAt: new Date(nowMs + LEASE_MS).toISOString(),
		limit: BATCH_SIZE,
	});
	let sent = 0;
	let failed = 0;
	for (const row of claimed) {
		let deliveryRef: string | null;
		try {
			deliveryRef = await deliver(env, db, row, now);
		} catch (error) {
			failed++;
			const message = errorMessage(error);
			try {
				await markCreditNoticeDeliveryFailed(db, {
					id: row.id,
					error: message,
					nextAttemptAt: retryAt(row.attemptCount + 1, nowMs),
					now: new Date().toISOString(),
				});
			} catch (markError) {
				console.warn(
					JSON.stringify({
						signal: "billing.credit_notice.mark_failed_failed",
						deliveryId: row.id,
						channel: row.channel,
						error: errorMessage(markError).slice(0, 240),
					}),
				);
			}
			console.warn(
				JSON.stringify({
					signal: "billing.credit_notice.delivery_failed",
					deliveryId: row.id,
					channel: row.channel,
					attempt: row.attemptCount + 1,
					error: message.slice(0, 240),
				}),
			);
			continue;
		}
		sent++;
		try {
			await markCreditNoticeDeliverySent(db, {
				id: row.id,
				deliveryRef,
				now: new Date().toISOString(),
			});
		} catch (error) {
			// The notice went out; marking it failed would schedule a resend.
			console.warn(
				JSON.stringify({
					signal: "billing.credit_notice.mark_sent_failed",
					deliveryId: row.id,
					channel: row.channel,
					deliveryRef,
					error: errorMessage(error).slice(0, 240),
				}),
			);
		}
	}
	return {
		planned: plan.notices,
		queued: plan.queued,
		expired,
		claimed: claimed.length,
		sent,
		failed,
	};
}
