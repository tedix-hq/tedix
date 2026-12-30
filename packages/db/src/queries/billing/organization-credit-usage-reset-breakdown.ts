export interface ResetOrganizationCreditUsageInput {
	id: string;
	organizationId: string;
	/** The billing period the caller read; the reset lands only while it is current. */
	periodStart: string;
	reason?: string | null;
	actor: { id: string; type: string };
	now: string;
	/**
	 * Use the organization's oldest unused, unexpired usage reset grant. The
	 * reset lands only if that grant is claimed in the same batch.
	 */
	useGrant?: boolean;
}

export interface OrganizationCreditUsageReset {
	/** Wallet events admitted through this instant do not draw from the restored allowance. */
	usageResetThroughMs: number;
	/** Plan credits the organization had used; they are available again. */
	includedCredits: number;
	/** Usage the organization total no longer shows, split like the meter. */
	breakdown: { ai: number; toolRuns: number; services: number };
	/** Purchased use that stays counted: top-ups already drawn and pay-as-you-go spend. */
	kept: { topUpCredits: number; paygCredits: number; paygChargeMicros: number };
	subjects: Array<{
		subjectKind: "tedi" | "member";
		subjectKey: string;
		usedCredits: number;
	}>;
}
