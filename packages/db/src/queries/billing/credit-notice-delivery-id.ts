import type { CreditNoticeDeliveryChannel } from "../../schema/billing-credits";

export function creditNoticeDeliveryId(input: {
	organizationId: string;
	periodStart: string;
	threshold: number;
	/** The capped member's sign-in subject; '' for the organization's notice. */
	subjectKey?: string;
	channel: CreditNoticeDeliveryChannel;
	recipientUserId: string;
}): string {
	return [
		"credit-notice",
		input.organizationId,
		input.periodStart,
		input.threshold,
		...(input.subjectKey ? [input.subjectKey] : []),
		input.channel,
		input.recipientUserId,
	].join(":");
}

export interface PlanCreditNoticeDeliveriesResult {
	notices: number;
	queued: number;
	/** Notices of an ended period or without a limit to measure; stamped, nothing queued. */
	stale: number;
}
