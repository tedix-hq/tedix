import type { OrganizationPurposeCharter } from "../../schema/organization-purpose";

export type OwnerAttentionKind = "decision" | "exception" | "outcome";

export interface OwnerAttentionItem {
	id: string;
	title: string;
	kind: OwnerAttentionKind;
	reason: string;
	priority: "urgent" | "high" | "normal" | "low";
	objectiveId: string | null;
	projectId: string | null;
	updatedAt: string;
	blocking: boolean;
}

export interface OrganizationOwnerBrief {
	generatedAt: string;
	purposeCharter: OrganizationPurposeCharter | null;
	needsJudgment: OwnerAttentionItem[];
	exceptions: OwnerAttentionItem[];
	outcomes: OwnerAttentionItem[];
	drift: {
		severity: "none" | "watch" | "action";
		activeObjectiveCount: number;
		unlinkedObjectiveCount: number;
		openWorkCount: number;
		unlinkedOpenWorkCount: number;
		activeOperationalExceptionCount: number;
		expiredOperationalExceptionCount: number;
		legacyUnclassifiedOpenWorkCount: number;
		charterReviewOverdue: boolean;
		summary: string;
	};
}
