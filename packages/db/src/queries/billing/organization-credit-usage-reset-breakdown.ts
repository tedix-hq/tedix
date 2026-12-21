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

/** Split `cut` across the meter totals in proportion, never below zero. */
export function cutBreakdown(values: [number, number, number], cut: number) {
	const total = values[0] + values[1] + values[2];
	const amount = Math.min(Math.max(cut, 0), total);
	if (amount === 0) return [0, 0, 0] as [number, number, number];
	const cuts = values.map((value) => Math.floor((value * amount) / total)) as [
		number,
		number,
		number,
	];
	let rest = amount - cuts[0] - cuts[1] - cuts[2];
	for (let index = 0; index < cuts.length && rest > 0; index += 1) {
		const extra = Math.min(rest, values[index]! - cuts[index]!);
		cuts[index]! += extra;
		rest -= extra;
	}
	return cuts;
}
